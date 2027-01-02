import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n";
import { ItemPage } from "../items/ItemsView";
import { useStore } from "../state/store";
import type { HandoverReceipt } from "./types";

async function receiptKey(bridge: string, home: string, scope: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([bridge, home, scope]));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join("-");
}

function message(state: string) {
  switch (state) {
    case "disabled": return t("handoff.disabled");
    case "session": return t("handoff.session");
    case "project": return t("handoff.project");
    case "context": case "clarify": return t("handoff.context");
    case "queued": case "reviewing": return t("handoff.queued");
    default: return t("handoff.checking");
  }
}

function Card({ bot, board, id, close }: { bot: string; board: string; id: string; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [task, setTask] = useState(id);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return createPortal(<dialog ref={ref} className="kb-task-dialog" aria-label={id} onCancel={close}>
    <ItemPage key={task} bot={bot} board={board} task={task} onOpen={setTask} onClose={close} />
  </dialog>, document.body);
}

type Entry = { ticket: string; intent?: string; result?: HandoverReceipt };

function savedEntries(key: string): Entry[] {
  const saved: unknown = JSON.parse(localStorage.getItem(key) || "[]");
  if (!Array.isArray(saved)) return [];
  return saved.slice(-8).flatMap((row) => {
    const ticket = typeof row === "string" ? row : row?.ticket;
    if (typeof ticket !== "string" || !/^\d{10}-[a-f0-9]{32}$/.test(ticket)) return [];
    return [{ ticket, intent: typeof row.intent === "string" ? row.intent : undefined }];
  });
}

function saveEntries(key: string, entries: Entry[]) {
  localStorage.setItem(key, JSON.stringify(entries.map(({ ticket, intent }) => intent ? { ticket, intent } : ticket)));
}

export function useHandover(bot: string, thread: string, cwd: string, enabled: boolean, ssh?: string) {
  const { hello, projects, threadHandover, conn } = useStore();
  const list = projects[bot];
  const roots = list?.projects.filter((p) => cwd && (p.path === cwd || p.folders.includes(cwd))) ?? [];
  const mapped = list?.session_projects[thread];
  const project = ssh ? roots.find((p) => p.id === mapped && !p.is_auto)?.id ?? ""
    : mapped || (roots.length === 1 ? roots[0].id : "");
  const scope = JSON.stringify([bot, thread, project]);
  const identity = JSON.stringify([scope, ssh, enabled]);
  const [loaded, setLoaded] = useState("");
  const preparing = useRef(false);
  const sequence = useRef(new Map<string, number>());
  const [key, setKey] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [card, setCard] = useState<HandoverReceipt>();
  const [error, setError] = useState("");
  const current = useRef("");
  const generation = useRef(0);
  useEffect(() => {
    setEntries([]);
    setCard(undefined);
    setError("");
    setKey("");
    setLoaded("");
    if (!enabled || !hello || !project) return;
    let live = true;
    void receiptKey(ssh?.slice(0, 32) || hello.bridge, hello.hermes.home, scope).then((hash) => {
      if (!live) return;
      const storage = `handover.${hash}`;
      setEntries(savedEntries(storage));
      setLoaded(identity);
      setKey(storage);
      current.current = storage;
    }).catch(() => { if (live) setError(t("handoff.session")); });
    return () => { live = false; current.current = ""; generation.current++; sequence.current.clear(); };
  }, [identity, hello?.bridge, hello?.hermes.home]);

  async function request(ticket: string, text?: string) {
    if (!key || current.current !== key || loaded !== identity) return;
    const epoch = generation.current;
    const attempt = (sequence.current.get(ticket) ?? 0) + 1;
    sequence.current.set(ticket, attempt);
    const result = await threadHandover({ bot, thread, project, ticket, ...(ssh ? { ssh } : {}), ...(text ? { text } : {}) })
      .catch((e) => ({ state: text && e?.sent === false ? "session" : "checking" }));
    if (key !== current.current || generation.current !== epoch || sequence.current.get(ticket) !== attempt) return;
    // A status read can arrive before the first write. It cannot authorise a retry.
    if (ssh && !text && result.state === "session") return;
    const refused = ssh && text && ["session", "project", "context", "disabled"].includes(result.state);
    if (refused) {
      try {
        saveEntries(key, savedEntries(key).map((row) => row.ticket === ticket ? { ticket } : row));
      } catch { setError(t("handoff.session")); }
    }
    setEntries((rows) => rows.map((entry) => {
      if (entry.ticket !== ticket || entry.result?.state === "filed") return entry;
      return { ticket, result, intent: refused ? undefined : entry.intent };
    }));
  }
  const waiting = entries.filter(({ result }) => !result || ["queued", "reviewing", "checking"].includes(result.state)).map((e) => e.ticket).join(",");
  useEffect(() => {
    if (!key || !waiting || conn !== "open") return;
    let live = true, timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    async function check() {
      await Promise.all(waiting.split(",").map((ticket) => request(ticket)));
      if (live && ++attempts < 60) timer = setTimeout(check, Math.min(attempts * 2000, 15000));
    }
    timer = setTimeout(check, 1500);
    return () => { live = false; clearTimeout(timer); };
  }, [key, waiting, conn, identity, loaded]);

  function send(text: string) {
    if (!key || !project || current.current !== key || loaded !== identity) {
      setError(t("handoff.project"));
      return false;
    }
    if (preparing.current) return false;
    if (!ssh) return submit(text);
    // Only confirmed or definitively refused entries can make room. Never discard an uncertain send.
    const evict = entries.find((row) => row.result?.state === "filed" || !row.intent || row.result?.state === "clarify");
    if (entries.length >= 8 && !evict) {
      setError(t("handoff.checking"));
      return false;
    }
    // Persist a scoped digest, never the instruction. A remount or a lost ack cannot mint a retry.
    preparing.current = true;
    const epoch = generation.current;
    void receiptKey(key, "intent", text).then((intent) => {
      if (epoch !== generation.current || current.current !== key) return;
      const prior = savedEntries(key).find((row) => row.intent === intent);
      if (prior) void request(prior.ticket);
      else submit(text, intent, entries.length >= 8 ? evict?.ticket : undefined);
    }).catch(() => setError(t("handoff.session"))).finally(() => { preparing.current = false; });
    return true;
  }

  function submit(text: string, intent?: string, evict?: string) {
    const random = crypto.randomUUID().replaceAll("-", "");
    const ticket = `${Math.floor(Date.now() / 1000)}-${ssh ? ssh.slice(0, 12) + random.slice(-20) : random}`;
    try {
      const keep = savedEntries(key).filter((row) => row.ticket !== evict);
      if (ssh && keep.length >= 8) { setError(t("handoff.checking")); return false; }
      saveEntries(key, [...keep, { ticket, intent }].slice(-8));
    } catch { setError(t("handoff.session")); return false; }
    setError("");
    setEntries((rows) => [...rows.filter((row) => row.ticket !== evict), { ticket, intent }].slice(-8));
    void request(ticket, text);
    return true;
  }
  const receipts = enabled && loaded === identity && (entries.length || error) ? <div className="thread-receipts" aria-live="polite">
    {error && <span role="alert">{error}</span>}
    {entries.map(({ ticket, result }) => <div key={ticket} data-testid="handover-receipt">
      {result?.state === "filed" && /^t_[0-9a-f]{8}$/.test(result.task ?? "") && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(result.board ?? "") ?
        <button type="button" onClick={() => setCard(result)}>{result.project} · {result.title} · {result.status} · {result.task} ↗</button>
        : <span>{message(result?.state ?? "checking")}</span>}
      <button type="button" onClick={() => void request(ticket)}>{t("handoff.refresh")}</button>
    </div>)}
    {card?.task && card.board && <Card bot={bot} board={card.board} id={card.task} close={() => setCard(undefined)} />}
  </div> : null;
  return { send: enabled && (!ssh || project) ? send : null, receipts };
}
