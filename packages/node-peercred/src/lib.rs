//! Native peer-credential syscalls for connected Unix domain sockets (Linux).
//!
//! Unlike a hand-rolled FFI, the struct layouts here come from the `libc`
//! crate, so there are no manually-computed offsets to get wrong. Linux only.

#![deny(clippy::all)]

use napi::bindgen_prelude::*;
use napi_derive::napi;

/// Kernel-attested credentials of the socket peer at connect time.
#[napi(object)]
pub struct Ucred {
    pub pid: i32,
    pub uid: u32,
    pub gid: u32,
}

/// `getsockopt(fd, SOL_SOCKET, SO_PEERCRED)`.
#[napi]
pub fn read_peer_cred(fd: i32) -> Result<Ucred> {
    // SAFETY: libc::ucred is POD; we pass a correctly-sized buffer and length.
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            &mut cred as *mut _ as *mut libc::c_void,
            &mut len,
        )
    };
    if rc != 0 {
        let e = std::io::Error::last_os_error();
        return Err(Error::new(
            Status::GenericFailure,
            format!("getsockopt(SO_PEERCRED) failed: {e}"),
        ));
    }
    Ok(Ucred {
        pid: cred.pid,
        uid: cred.uid,
        gid: cred.gid,
    })
}

/// `getsockopt(fd, SOL_SOCKET, SO_PEERPIDFD)` (Linux >= 6.5).
///
/// Returns an owned pidfd. The error carries `code = "ENOPROTOOPT"` when the
/// kernel is too old, so the JS layer can refuse rather than fall back.
#[napi]
pub fn read_peer_pidfd(fd: i32) -> Result<i32> {
    // SO_PEERPIDFD is not yet in the libc crate constants on all versions.
    const SO_PEERPIDFD: libc::c_int = 77;
    let mut pidfd: i32 = -1;
    let mut len = std::mem::size_of::<i32>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_SOCKET,
            SO_PEERPIDFD,
            &mut pidfd as *mut _ as *mut libc::c_void,
            &mut len,
        )
    };
    if rc != 0 {
        let e = std::io::Error::last_os_error();
        let raw = e.raw_os_error().unwrap_or(0);
        let mut err = Error::new(
            Status::GenericFailure,
            format!("getsockopt(SO_PEERPIDFD) failed: {e}"),
        );
        if raw == libc::ENOPROTOOPT {
            err = Error::new(Status::GenericFailure, "ENOPROTOOPT".to_string());
        }
        return Err(err);
    }
    Ok(pidfd)
}

/// `pidfd_send_signal(pidfd, 0, ...)`. Signal 0 is an existence check only.
/// Returns true if the original process incarnation is still alive, false on
/// ESRCH (it has exited — so its pid may now be reused).
#[napi]
pub fn pidfd_is_alive(pidfd: i32) -> Result<bool> {
    let rc = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            pidfd as libc::c_long,
            0 as libc::c_long,
            std::ptr::null::<libc::c_void>(),
            0 as libc::c_long,
        )
    };
    if rc == 0 {
        return Ok(true);
    }
    let e = std::io::Error::last_os_error();
    match e.raw_os_error() {
        Some(libc::ESRCH) => Ok(false),
        _ => Err(Error::new(
            Status::GenericFailure,
            format!("pidfd_send_signal failed: {e}"),
        )),
    }
}

/// `close(fd)` — release a pidfd.
#[napi]
pub fn close_fd(fd: i32) {
    unsafe {
        libc::close(fd);
    }
}
