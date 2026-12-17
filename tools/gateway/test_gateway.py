import unittest
from unittest.mock import Mock, patch
import struct
from tools.gateway import el600_gateway as gw


def frame(body):
    return body + gw.crc16(body)


class GatewayTest(unittest.TestCase):
    probe = bytes.fromhex('01 03 01 01 00 01 D4 36')
    reply = bytes.fromhex('01 03 02 00 E0 B9 CC')

    def test_ranges(self):
        for addr, n in [(0,16),(16,16),(32,8),(64,9),(256,9),(257,1),(264,1)]:
            self.assertEqual(gw.request_error(1,struct.pack('>BHH',3,addr,n)),0)
        for addr, n in [(0,17),(32,9),(40,1),(72,2),(257,0),(264,2),(65535,1)]:
            self.assertTrue(gw.request_error(1,struct.pack('>BHH',3,addr,n)))

    def test_invalid_never_opens_port(self):
        port = gw.RtuPort('unused',19200)
        port.open = Mock(side_effect=AssertionError)
        for data in ['010601010001','010301010000','000301010001','01030101','01030101000100']:
            with self.assertRaises(ValueError):
                port.transact(frame(bytes.fromhex(data)))
        port.open.assert_not_called()

    def test_response_shape(self):
        self.assertTrue(gw.valid_reply(self.probe,self.reply))
        self.assertTrue(gw.valid_reply(self.probe,frame(bytes.fromhex('018302'))))
        for body in ['02030200e0','01040200e0','01030400e000e0','01030100e0','01830200']:
            self.assertFalse(gw.valid_reply(self.probe,frame(bytes.fromhex(body))))
        for data in [self.reply[:-1],self.reply+b'x',self.reply[:-1]+b'x']:
            self.assertFalse(gw.valid_reply(self.probe,data))

    def test_fragmented_read_and_reopen(self):
        port = gw.RtuPort('unused',19200)
        port.h = 1
        port.open = Mock(side_effect=lambda: setattr(port,'h',2))
        port._read_now = Mock(side_effect=[self.reply[:2],self.reply[2:5],self.reply[5:]])
        def write(handle, data, size, count, extra):
            count._obj.value = size
            return True
        with patch.object(gw,'k32') as api, patch.object(gw.time,'sleep'):
            api.PurgeComm.side_effect = [False,True]
            api.WriteFile.side_effect = write
            self.assertEqual(port.transact(self.probe), self.reply)
            port.open.assert_called_once()
            self.assertEqual((port.ok,port.fail),(1,0))

    def test_tcp_handler(self):
        def mbap(tid,uid,pdu):
            return struct.pack('>HHHB',tid,0,len(pdu)+1,uid)+pdu
        pdu=self.probe[1:-2]
        data=bytearray(mbap(1,1,b'\x06')+mbap(2,1,pdu+b'x')+mbap(3,2,pdu)+mbap(4,1,pdu))
        def recv(n):
            chunk=bytes(data[:min(n,2)])
            del data[:len(chunk)]
            return chunk
        sock,server=Mock(),Mock()
        sock.recv.side_effect=recv
        server.rtu.transact.return_value=self.reply
        with patch('builtins.print'):
            gw.Handler(sock,('test',0),server)
        server.rtu.transact.assert_called_once_with(self.probe)
        self.assertEqual([c.args[0] for c in sock.sendall.call_args_list],[
            mbap(1,1,b'\x86\x01'),mbap(2,1,b'\x83\x03'),
            mbap(3,2,b'\x83\x0b'),mbap(4,1,self.reply[1:-2])])
