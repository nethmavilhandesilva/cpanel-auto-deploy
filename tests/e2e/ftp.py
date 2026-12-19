from pyftpdlib.authorizers import DummyAuthorizer
from pyftpdlib.handlers import TLS_FTPHandler
from pyftpdlib.servers import ThreadedFTPServer
import sys
a=DummyAuthorizer(); a.add_user('dep@x.lk','p"a\\s#s $1',sys.argv[2],perm='elradfmwMT')
h=TLS_FTPHandler; h.certfile='both.pem'; h.authorizer=a; h.tls_control_required=True; h.tls_data_required=True
ThreadedFTPServer(('127.0.0.1',int(sys.argv[1])),h).serve_forever()
