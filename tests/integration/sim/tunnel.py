# Stands in for "devtunnel host" and "devtunnel connect": forwards 127.0.0.1:8787 over a Unix socket.
import fcntl, os, socket, struct, sys, threading
mode, sock = sys.argv[1:]
def pump(a, b):
    try:
        while data := a.recv(65536): b.sendall(data)
    except OSError: pass
    for s in (a, b):
        try: s.shutdown(socket.SHUT_RDWR)
        except OSError: pass
def serve(server, dial):
    while True:
        a, _ = server.accept()
        try: b = dial()
        except OSError: a.close(); continue
        for p in ((a, b), (b, a)): threading.Thread(target=pump, args=p, daemon=True).start()
def unix():
    s = socket.socket(socket.AF_UNIX); s.connect(sock); return s
s = socket.socket(); fcntl.ioctl(s, 0x8914, struct.pack('16sh14x', b'lo', 0x1 | 0x40)); s.close()  # loopback up
if mode == 'host':
    server = socket.socket(socket.AF_UNIX); server.bind(sock); server.listen(50)
    serve(server, lambda: socket.create_connection(('127.0.0.1', 8787)))
else:
    server = socket.socket(); server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(('127.0.0.1', 8787)); server.listen(50); serve(server, unix)
