// SPDX-License-Identifier: Apache-2.0
// Original Trace Flow code. Platform-specific allocator tuning and idle page reclamation so
// long-running collector daemons return freed heap memory to the OS between sync cycles.

//! Process allocator tuning and idle heap reclamation.
//!
//! Streaming parsers keep peak allocation small, and these hooks make sure temporary per-batch
//! heap bursts (fact vectors, SQLite pages, HTTP buffers) are returned to the OS instead of
//! remaining resident across 5-minute idle windows:
//!
//! - **Linux glibc:** [`configure_allocator`] caps malloc arenas and disables dynamic mmap
//!   threshold growth at process startup; [`reclaim_memory`] calls `malloc_trim(0)`.
//! - **macOS:** [`reclaim_memory`] calls `malloc_zone_pressure_relief(NULL, 0)` to purge empty
//!   magazine pages back to the VM system.
//! - **Other targets:** no-ops.

/// Configure the process allocator for a low-concurrency, memory-frugal background daemon.
///
/// Must be called early in `main()` before worker threads or large allocations run.
pub fn configure_allocator() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // glibc <malloc.h> option constants.
        const M_TRIM_THRESHOLD: std::ffi::c_int = -1;
        const M_MMAP_THRESHOLD: std::ffi::c_int = -3;
        const M_ARENA_MAX: std::ffi::c_int = -8;
        const THRESHOLD_BYTES: std::ffi::c_int = 128 * 1024;

        unsafe extern "C" {
            fn mallopt(param: std::ffi::c_int, value: std::ffi::c_int) -> std::ffi::c_int;
        }
        // SAFETY: `mallopt` is documented by glibc as MT-Unsafe and must only be invoked once
        // during single-threaded process startup (before spawning worker threads or concurrent
        // allocations). Option codes are valid glibc `<malloc.h>` constants; unsupported options
        // return 0 and are safely ignored.
        unsafe {
            let _ = mallopt(M_ARENA_MAX, 2);
            let _ = mallopt(M_MMAP_THRESHOLD, THRESHOLD_BYTES);
            let _ = mallopt(M_TRIM_THRESHOLD, THRESHOLD_BYTES);
        }
    }
}

/// Ask the platform allocator to return unused free heap pages to the operating system.
///
/// Safe to call at any time (for example after dropping a sync batch or finishing a sync cycle).
pub fn reclaim_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> std::ffi::c_int;
        }
        // SAFETY: `malloc_trim(0)` releases eligible free heap memory across glibc arenas.
        unsafe {
            let _ = malloc_trim(0);
        }
    }

    #[cfg(target_os = "macos")]
    {
        unsafe extern "C" {
            // `<malloc/malloc.h>`: `size_t malloc_zone_pressure_relief(malloc_zone_t *, size_t);`
            // `NULL` purges every zone; `goal = 0` frees as much unused magazine memory as possible.
            fn malloc_zone_pressure_relief(zone: *mut std::ffi::c_void, goal: usize) -> usize;
        }
        // SAFETY: `NULL` zone and `goal = 0` is documented by Apple `<malloc/malloc.h>` to purge
        // unused memory across all allocator zones.
        unsafe {
            let _ = malloc_zone_pressure_relief(std::ptr::null_mut(), 0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reclaim_memory_runs_without_panicking() {
        // Note: `configure_allocator()` is intentionally not called inside the parallel libtest
        // harness because glibc documents `mallopt` as MT-Unsafe (startup-only before threads).
        let scratch = vec![42u8; 512 * 1024];
        drop(scratch);
        reclaim_memory();
    }
}
