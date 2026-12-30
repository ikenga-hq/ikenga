//! A child together with all it starts, so that both can be ended as one.
//!
//! Unix: a process group. Windows: a job object. There the child is made suspended and let go
//! only once it is in the job, so nothing it starts can be outside.
//!
//! Letting go of a [`Tree`] ends nothing: what a hook or a script leaves running on purpose
//! goes on, and so does the child itself if Ikenga is closed.

use std::io;

/// See the module's words. Kept for as long as the child may have to be ended.
pub struct Tree {
    #[cfg(unix)]
    leader: Option<u32>,
    #[cfg(windows)]
    job: std::os::windows::io::OwnedHandle,
}

#[cfg(unix)]
impl Tree {
    /// `child` leads its own group (`PipedOpts::new_process_group`).
    pub(super) fn of(child: &tokio::process::Child) -> io::Result<Self> {
        Ok(Self { leader: child.id() })
    }

    fn signal(&self, sig: libc::c_int) {
        if let Some(pid) = self.leader {
            // SAFETY: a plain system call; a group that is gone is no trouble.
            unsafe { libc::kill(-(pid as libc::pid_t), sig) };
        }
    }

    /// Ask it to end. `false`: there is no way to ask here, so it has to be [ended](Self::end).
    pub fn ask(&self) -> bool {
        self.signal(libc::SIGTERM);
        true
    }

    /// End all of it now.
    pub fn end(&self) {
        self.signal(libc::SIGKILL);
    }

    /// Whether it is known that nothing of it is left.
    pub fn is_empty(&self) -> bool {
        // SAFETY: as above; signal 0 only asks.
        self.leader
            .is_none_or(|pid| unsafe { libc::kill(-(pid as libc::pid_t), 0) } != 0)
    }
}

#[cfg(windows)]
mod windows {
    use std::os::windows::io::{AsRawHandle as _, FromRawHandle as _, OwnedHandle};

    use windows_sys::Win32::Foundation::{INVALID_HANDLE_VALUE, WAIT_FAILED};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        QueryInformationJobObject, TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    };
    use windows_sys::Win32::System::Threading::{OpenThread, ResumeThread, THREAD_SUSPEND_RESUME};

    use super::*;

    /// What a program that was ended this way is said to have answered.
    const ENDED: u32 = 1;

    impl Tree {
        /// `child` was made suspended and hasn't run yet. If this fails it never does: the
        /// caller ends it.
        pub(in crate::executor) fn of(child: &tokio::process::Child) -> io::Result<Self> {
            let gone = || io::Error::other("it ended before it began");
            let process = child.raw_handle().ok_or_else(gone)?;
            // SAFETY: no name and no attributes; the handle is ours from here on.
            let job = unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return Err(io::Error::last_os_error());
                }
                OwnedHandle::from_raw_handle(job)
            };
            // SAFETY: both handles are open for the whole call.
            if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process) } == 0 {
                return Err(io::Error::last_os_error());
            }
            resume(child.id().ok_or_else(gone)?)?;
            Ok(Self { job })
        }

        pub fn ask(&self) -> bool {
            false
        }

        pub fn end(&self) {
            // SAFETY: the job is ours and open.
            if unsafe { TerminateJobObject(self.job.as_raw_handle(), ENDED) } == 0 {
                log::warn!(
                    "a program could not be ended: {}",
                    io::Error::last_os_error()
                );
            }
        }

        pub fn is_empty(&self) -> bool {
            let mut told = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            // SAFETY: `told` is what is asked for, and as long as is said.
            let ok = unsafe {
                QueryInformationJobObject(
                    self.job.as_raw_handle(),
                    JobObjectBasicAccountingInformation,
                    (&raw mut told).cast(),
                    size_of_val(&told) as u32,
                    std::ptr::null_mut(),
                )
            };
            ok != 0 && told.ActiveProcesses == 0
        }
    }

    /// Let a suspended program run. It has one thread, but which is only told by the list of
    /// all; the standard library keeps the handle to itself.
    fn resume(pid: u32) -> io::Result<()> {
        // SAFETY: the list is ours; each entry says its own length before it is filled.
        unsafe {
            let all = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if all == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            let all = OwnedHandle::from_raw_handle(all);
            let mut entry = THREADENTRY32 {
                dwSize: size_of::<THREADENTRY32>() as u32,
                ..Default::default()
            };
            let mut more = Thread32First(all.as_raw_handle(), &mut entry);
            while more != 0 {
                if entry.th32OwnerProcessID == pid {
                    let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                    if thread.is_null() {
                        return Err(io::Error::last_os_error());
                    }
                    let thread = OwnedHandle::from_raw_handle(thread);
                    return match ResumeThread(thread.as_raw_handle()) {
                        WAIT_FAILED => Err(io::Error::last_os_error()),
                        _ => Ok(()),
                    };
                }
                more = Thread32Next(all.as_raw_handle(), &mut entry);
            }
        }
        Err(io::Error::other("it could not be started"))
    }
}
