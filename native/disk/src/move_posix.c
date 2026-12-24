/* One same-volume move that never replaces its target, on macOS and Linux. */
#ifdef __linux__
#define _GNU_SOURCE
#endif

#include <errno.h>
#include <stdio.h>
#include <sys/stat.h>
#ifdef __linux__
#include <fcntl.h>
#endif

#include "disk.h"

static disk_result from_errno(int error) {
  disk_code code;
  switch (error) {
    case EEXIST:
    case ENOTEMPTY: code = DISK_EXISTS; break;
    case EBUSY:
    case ETXTBSY: code = DISK_BUSY; break;
    case EACCES:
    case EPERM:
    case EROFS: code = DISK_DENIED; break;
    case ENOENT:
    case ENOTDIR: code = DISK_MISSING; break;
    case EXDEV: code = DISK_DEVICE; break;
    case ELOOP: code = DISK_CHANGED; break;
    case ENAMETOOLONG: code = DISK_INVALID; break;
    /* Linux gives EINVAL for a file system without RENAME_NOREPLACE, macOS ENOTSUP. */
    case EINVAL:
    case ENOSYS:
#if defined(EOPNOTSUPP) && EOPNOTSUPP != ENOTSUP
    case EOPNOTSUPP:
#endif
    case ENOTSUP: code = DISK_UNSUPPORTED; break;
    default: code = DISK_FAILED; break;
  }
  return disk_result_of(code, (uint32_t)error);
}

static disk_result check(const char* path, disk_identity expected) {
  struct stat st;
  if (lstat(path, &st) != 0) return from_errno(errno);
  if (!S_ISREG(st.st_mode) && !S_ISDIR(st.st_mode)) return disk_result_of(DISK_CHANGED, 0);
  if (S_ISREG(st.st_mode) && st.st_nlink != 1) return disk_result_of(DISK_CHANGED, 0);
  /* Node widens a signed 32-bit dev_t the same way on macOS. */
  if ((uint64_t)st.st_dev != expected.dev || (uint64_t)st.st_ino != expected.ino) return disk_result_of(DISK_CHANGED, 0);
  return disk_result_of(DISK_OK, 0);
}

disk_result disk_move_exclusive(const char* source, const char* target, disk_identity expected) {
  disk_result r = check(source, expected);
  if (r.code != DISK_OK) return r;
  /* The system calls a move onto the item's own name, or that name in another case, a success. */
  if (check(target, expected).code == DISK_OK) return disk_result_of(DISK_EXISTS, 0);
#ifdef __APPLE__
  if (renamex_np(source, target, RENAME_EXCL) != 0) return from_errno(errno);
#else
  if (renameat2(AT_FDCWD, source, AT_FDCWD, target, RENAME_NOREPLACE) != 0) return from_errno(errno);
#endif
  /* The source could have been swapped between the check and the move. The caller reinspects both ends. */
  r = check(target, expected);
  return r.code == DISK_MISSING ? disk_result_of(DISK_CHANGED, r.system) : r;
}
