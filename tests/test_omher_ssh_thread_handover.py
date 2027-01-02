"""Rule 47: only the selected SSH desktop can hand a recorded Space thread to Bot Chat."""
import asyncio
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

with patch.object(sys, 'path', [str(Path(__file__).parent), *sys.path]):
    import test_omher_thread_handover as local


class DesktopSocket:
    request_headers = {'origin': 'tauri://localhost'}

    async def send(self, raw):
        self.reply = json.loads(raw)['result']


@unittest.skipUnless(hasattr(os, 'O_NOFOLLOW'), 'private receipts')
class SSHTests(unittest.TestCase):
    frame = local.DesktopTests.frame
    rpc = local.DesktopTests.rpc
    resolve = local.DesktopTests.resolve
    send = local.DesktopTests.send

    def setUp(self):
        local.DesktopTests.setUp(self)
        self.bridge.local_desktop = False
        self.ws = DesktopSocket()
        self.bridge.clients = {self.ws}
        self.select()

    def select(self):
        self.bridge.select_ssh_server()
        asyncio.run(self.bridge._handle_frame(self.ws, '{"id":"1","op":"hello"}'))
        self.assertEqual(self.ws.reply['sshHandover'], self.bridge.ssh_handover)

    def request(self):
        p = dict(self.frame(), ssh=self.bridge.ssh_handover)
        p['ticket'] = p['ticket'][:11] + p['ssh'][:12] + p['ticket'][-20:]
        return p

    def test_only_one_admission_and_lookup_never_submits(self):
        p = self.request()
        lookup = {k: v for k, v in p.items() if k != 'text'}
        self.assertNotEqual(self.send(lookup)['state'], 'queued')
        self.assertFalse(self.sent)

        async def race():
            return await asyncio.gather(*(self.bridge.op_thread_handover(p, self.ws) for _ in range(4)))

        self.assertIn('queued', [r['state'] for r in asyncio.run(race())])
        self.assertEqual(self.send(lookup)['state'], 'queued')
        self.assertEqual(len(self.sent), 1)
        self.assertEqual(self.sent[0]['session_id'], self.conn.main_id)

    def test_native_board_after_lost_response(self):
        result = local.native(dict(self.frame(), remote_fixture=True))
        self.assertEqual((result['submissions'], result['cards']), (1, 1))
        self.assertEqual(result['receipt']['state'], 'filed')
        self.assertEqual(result['receipt']['board'], 'default')

    def test_reconnect_is_status_only_and_rebinding_fails_closed(self):
        p = self.request()
        self.assertEqual(self.send(p)['state'], 'queued')
        self.assertEqual(self.send(dict(p, text='/handover Different intent'))['state'], 'context')
        self.select()
        self.assertEqual(self.send(p)['state'], 'session')
        del p['text']
        p['ssh'] = self.bridge.ssh_handover
        self.assertEqual(self.send(p)['state'], 'queued')
        self.assertEqual(self.send(dict(p, thread='beta', project='p_beta'))['state'], 'session')
        self.conn.main_id = self.conn.main_stored = 'other'
        self.assertEqual(self.send(p)['state'], 'session')
        self.assertEqual(len(self.sent), 1)

    def test_owner_change_during_stage(self):
        async def move(conn, method, **params):
            result = await self.rpc(method, **params)
            if method == 'plugin.omh.stage_thread_handover':
                self.projects[0]['sessionIds'] = []
            return result

        p = self.request()
        with patch.object(self.bridge, '_call', side_effect=move):
            self.assertEqual(self.send(p)['state'], 'session')
        self.assertFalse(self.sent)
        self.projects[0]['sessionIds'] = ['alpha']
        self.assertEqual(self.host.open(local.relay.PREFIX + p['ticket'])['action'], 'block')

    def test_disconnected_before_and_after_admission(self):
        p = self.request()
        self.bridge.clients.clear()
        self.assertEqual(self.send(p)['state'], 'session')
        self.bridge.clients.add(self.ws)
        self.assertFalse(self.sent)

        async def lose_reply(conn, method, **params):
            result = await self.rpc(method, **params)
            if method == 'prompt.submit':
                self.bridge.clients.clear()
                raise TimeoutError('admission reply lost')
            return result

        with patch.object(self.bridge, '_call', side_effect=lose_reply), self.assertRaises(TimeoutError):
            self.send(p)
        self.bridge.clients.add(self.ws)
        self.select()
        del p['text']
        p['ssh'] = self.bridge.ssh_handover
        self.assertEqual(self.send(p)['state'], 'checking')
        self.assertEqual(len(self.sent), 1)

    def test_old_rpc_cannot_stage_and_server_is_part_of_binding(self):
        async def legacy(conn, method, **params):
            if method == 'plugin.omh.stage_thread_handover':
                self.assertNotIn('payload', params)
                return {'state': 'staged'}
            return await self.rpc(method, **params)

        p = self.request()
        with patch.object(self.bridge, '_call', side_effect=legacy):
            self.assertEqual(self.send(p)['state'], 'session')
        self.assertFalse(self.sent)
        b = local.relay.Binding(self.host.home, 'default', 'alpha', self.conn.main_id, 'p_alpha', p['ticket'])
        with self.assertRaises(PermissionError):
            b.status()  # local and SSH receipts are never interchangeable

    def test_hello_is_bound_to_one_socket(self):
        second = DesktopSocket()
        self.bridge.clients.add(second)
        reply = asyncio.run(self.bridge.op_thread_handover(self.request(), second))
        self.assertEqual(reply['state'], 'session')
        self.assertFalse(self.sent)

    def test_refuse_untrusted_clients_and_stale_projects(self):
        p = self.request()
        for extra in [dict(ssh=''), dict(ssh='b' * 32), dict(phone=True), dict(bot='peer:default'),
                      dict(text='/handover '), dict(project='p_beta'), dict(cwd='/fake'), dict(queued=True)]:
            self.assertNotEqual(self.send({**p, **extra})['state'], 'queued')
        for origin in ('', 'https://example.org'):
            with patch.object(self.ws, 'request_headers', {'origin': origin}):
                self.assertEqual(self.send(p)['state'], 'session')
        with patch.object(self.bridge, 'read_only', True):
            self.assertEqual(self.send(p)['state'], 'session')
        with patch.object(self.bridge, 'ssh_handover', ''):
            self.assertEqual(self.send(p)['state'], 'session')
        self.projects[0]['sessionIds'] = []
        self.assertEqual(self.send(p)['state'], 'project')
        self.assertFalse(self.sent)
