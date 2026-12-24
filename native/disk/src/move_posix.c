/* One same-volume move that never replaces its target, on macOS and Linux. */
#ifdef __linux__
#define _GNU_SOURCE
#endif

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#ifdef __linux__
#include <fcntl.h>
#include <sys/vfs.h>
#else
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/param.h>
#include <unistd.h>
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

/* FAT and exFAT make up a file's id from where it is, so a move changes it. */
static disk_result check_volume(const char* path) {
  struct statfs volume;
  if (statfs(path, &volume) != 0) return from_errno(errno);
#ifdef __APPLE__
  {
    struct attrlist want;
    struct {
      u_int32_t length;
      vol_capabilities_attr_t can;
    } __attribute__((aligned(4), packed)) got;
    memset(&want, 0, sizeof(want));
    want.bitmapcount = ATTR_BIT_MAP_COUNT;
    want.volattr = ATTR_VOL_INFO | ATTR_VOL_CAPABILITIES;
    if (getattrlist(volume.f_mntonname, &want, &got, sizeof(got), 0) != 0) return from_errno(errno);
#define CAN(set, what) ((got.can.valid[set] & (what)) && (got.can.capabilities[set] & (what)))
    if (got.length < sizeof(got) || !CAN(VOL_CAPABILITIES_FORMAT, VOL_CAP_FMT_PERSISTENTOBJECTIDS) || !CAN(VOL_CAPABILITIES_INTERFACES, VOL_CAP_INT_RENAME_EXCL)) return disk_result_of(DISK_UNSUPPORTED, 0);
#undef CAN
  }
#else
  /* MSDOS_SUPER_MAGIC and EXFAT_SUPER_MAGIC. Nothing says beforehand whether another file system has RENAME_NOREPLACE. */
  if ((uint32_t)volume.f_type == 0x4d44u || (uint32_t)volume.f_type == 0x2011BAB0u) return disk_result_of(DISK_UNSUPPORTED, 0);
#endif
  return disk_result_of(DISK_OK, 0);
}

disk_result disk_verify_volume(const char* path) {
  struct stat st;
  if (lstat(path, &st) != 0) return from_errno(errno);
  if (!S_ISREG(st.st_mode) && !S_ISDIR(st.st_mode)) return disk_result_of(DISK_CHANGED, 0);
  return check_volume(path);
}

/* Whether the target is somewhere inside the source folder. */
static bool within(const char* source, const char* target) {
  bool inside = false;
  char* parent = strdup(target);
  char *from = NULL, *to = NULL;
  char* last = parent ? strrchr(parent, '/') : NULL;
  if (last) {
    last[last == parent ? 1 : 0] = 0;
    from = realpath(source, NULL);
    to = realpath(parent, NULL);
    if (from && to) {
      size_t length = strlen(from);
      inside = strncmp(from, to, length) == 0 && (to[length] == 0 || to[length] == '/');
    }
  }
  free(from);
  free(to);
  free(parent);
  return inside;
}

/* The system's EINVAL has two causes: no exclusive move on this volume, or a folder moved into itself. */
static disk_result from_move(int error, const char* source, const char* target) {
  if (error == EINVAL && within(source, target)) return disk_result_of(DISK_INVALID, (uint32_t)error);
  return from_errno(error);
}

disk_result disk_move_exclusive(const char* source, const char* target, disk_identity expected) {
  disk_result r = check(source, expected);
  if (r.code == DISK_OK) r = check_volume(source);
  if (r.code != DISK_OK) return r;
  /* The system calls a move onto the item's own name, or that name in another case, a success. */
  if (check(target, expected).code == DISK_OK) return disk_result_of(DISK_EXISTS, 0);
#ifdef __APPLE__
  if (renamex_np(source, target, RENAME_EXCL) != 0) return from_move(errno, source, target);
#else
  if (renameat2(AT_FDCWD, source, AT_FDCWD, target, RENAME_NOREPLACE) != 0) return from_move(errno, source, target);
#endif
  /* The source could have been swapped between the check and the move. The caller reinspects both ends. */
  r = check(target, expected);
  return r.code == DISK_MISSING ? disk_result_of(DISK_CHANGED, r.system) : r;
}
