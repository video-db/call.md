#ifndef CALLMD_DISK_H_
#define CALLMD_DISK_H_

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Every refusal carries this text. Packaging also uses it to find renamed copies of the addon. */
#define DISK_MARK "callmd-disk-addon"

/* UTF-16 units on Windows, UTF-8 bytes elsewhere. */
#ifdef _WIN32
typedef wchar_t disk_char;
#else
typedef char disk_char;
#endif

/* Nothing but the module entry point is visible outside the addon. */
#ifndef _WIN32
#pragma GCC visibility push(hidden)
#endif

typedef enum {
  DISK_OK = 0,
  DISK_INVALID,     /* the arguments are not usable */
  DISK_EXISTS,      /* the target is occupied */
  DISK_BUSY,        /* another handle is in the way */
  DISK_DENIED,      /* no permission (Windows reports contention the same way, so it gives DISK_BUSY) */
  DISK_MISSING,     /* the source or a parent is not there */
  DISK_CHANGED,     /* a link, or not the file the caller verified */
  DISK_NOT_PRIVATE, /* not owned by, or open to more than, the current user */
  DISK_DEVICE,      /* the two paths are on different volumes */
  DISK_UNSUPPORTED, /* this volume or system has no exclusive move, or does not keep file ids */
  DISK_FAILED
} disk_code;

typedef struct {
  disk_code code;
  uint32_t system; /* errno or GetLastError, 0 when the refusal is ours */
} disk_result;

/* The same bits as Node's fs.stat with { bigint: true }, which shows them as signed: an id of 2^63 or more is negative there. */
typedef struct {
  uint64_t dev;
  uint64_t ino;
} disk_identity;

/* DISK_UNSUPPORTED for a volume that cannot do what follows: a move that never replaces, ids that stay with their file and,
   on Windows, owners. The move asks it too. Where the system cannot say, the move itself refuses and changes nothing. */
disk_result disk_verify_volume(const disk_char* path);
disk_result disk_move_exclusive(const disk_char* source, const disk_char* target, disk_identity expected);

#ifdef _WIN32
typedef struct {
  disk_identity identity;
  uint64_t size;
  bool directory;
} disk_info;

disk_result disk_create_private_dir(const disk_char* path, disk_info* info);
disk_result disk_create_private_stage(const disk_char* path, disk_info* info);
disk_result disk_write_private_stage(const disk_char* path, disk_identity expected, const uint8_t* bytes, size_t length, disk_info* info);
disk_result disk_verify_private(const disk_char* path, const disk_identity* expected, disk_info* info);
#endif

#ifndef _WIN32
#pragma GCC visibility pop
#endif

static inline disk_result disk_result_of(disk_code code, uint32_t system) {
  disk_result r;
  r.code = code;
  r.system = system;
  return r;
}

#endif
