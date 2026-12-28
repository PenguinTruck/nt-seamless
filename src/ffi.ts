import { dlopen, FFIType, ptr } from "bun:ffi";

export const LOCK_SH = 1;
export const LOCK_EX = 2;
export const LOCK_NB = 4;
export const LOCK_UN = 8;

const AF_VSOCK = 40;
const SOCK_STREAM = 1;
const O_NONBLOCK = 0x800;
const F_GETFL = 3;
const F_SETFL = 4;
const POLLOUT = 0x004;
const SOL_SOCKET = 1;
const SO_ERROR = 4;

const libc = dlopen("libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  connect: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
  close: { args: [FFIType.i32], returns: FFIType.i32 },
  fcntl: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
  getsockopt: {
    args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr],
    returns: FFIType.i32,
  },
  fchmod: { args: [FFIType.i32, FFIType.u32], returns: FFIType.i32 },
});

export function flockFd(fd: number, op: number): boolean {
  return libc.symbols.flock(fd, op) === 0;
}

/**
 * Probe whether a guest AF_VSOCK stream port (e.g. nt-vsock-rdp on 3389) accepts connections.
 * Non-blocking connect + poll with millisecond timeout.
 */
export function probeVsockRdp(cid: number, port = 3389, timeoutMs = 350): boolean {
  if (cid <= 0) return false;
  const fd = libc.symbols.socket(AF_VSOCK, SOCK_STREAM, 0);
  if (fd < 0) return false;
  try {
    const flags = libc.symbols.fcntl(fd, F_GETFL, 0);
    if (flags >= 0) {
      libc.symbols.fcntl(fd, F_SETFL, flags | O_NONBLOCK);
    }
    // struct sockaddr_vm (16 bytes):
    //   u16 svm_family = AF_VSOCK (40)
    //   u16 svm_reserved1 = 0
    //   u32 svm_port
    //   u32 svm_cid
    //   u8  svm_zero[4]
    const sa = Buffer.alloc(16);
    sa.writeUInt16LE(AF_VSOCK, 0);
    sa.writeUInt16LE(0, 2);
    sa.writeUInt32LE(port >>> 0, 4);
    sa.writeUInt32LE(cid >>> 0, 8);

    const rc = libc.symbols.connect(fd, ptr(sa), 16);
    if (rc === 0) return true;

    // struct pollfd { int fd; short events; short revents; }
    const pfd = Buffer.alloc(8);
    pfd.writeInt32LE(fd, 0);
    pfd.writeInt16LE(POLLOUT, 4);
    pfd.writeInt16LE(0, 6);
    const pr = libc.symbols.poll(ptr(pfd), 1n, Math.max(10, Math.floor(timeoutMs)));
    if (pr <= 0) return false;

    const revents = pfd.readInt16LE(6);
    if ((revents & POLLOUT) === 0) return false;

    const soErr = Buffer.alloc(4);
    const optLen = Buffer.alloc(4);
    optLen.writeUInt32LE(4, 0);
    if (libc.symbols.getsockopt(fd, SOL_SOCKET, SO_ERROR, ptr(soErr), ptr(optLen)) !== 0) {
      return false;
    }
    return soErr.readInt32LE(0) === 0;
  } catch {
    return false;
  } finally {
    libc.symbols.close(fd);
  }
}
