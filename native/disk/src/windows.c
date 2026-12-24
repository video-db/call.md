/* The exclusive move and the owner-only files and folders, on Windows. */
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <aclapi.h>
#include <stdlib.h>

#include "disk.h"

#define SHARE_ALL (FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
/* The item itself, never what a link or junction points at; the second flag lets a folder be opened. */
#define OPEN_ITEM (FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)

static disk_result from_error(DWORD error) {
  disk_code code;
  switch (error) {
    case ERROR_ALREADY_EXISTS:
    case ERROR_FILE_EXISTS: code = DISK_EXISTS; break;
    case ERROR_ACCESS_DENIED: /* also what a handle without delete sharing gives a folder move */
    case ERROR_SHARING_VIOLATION:
    case ERROR_LOCK_VIOLATION:
    case ERROR_BUSY: code = DISK_BUSY; break;
    case ERROR_FILE_NOT_FOUND:
    case ERROR_PATH_NOT_FOUND: code = DISK_MISSING; break;
    case ERROR_NOT_SAME_DEVICE: code = DISK_DEVICE; break;
    case ERROR_INVALID_NAME:
    case ERROR_BAD_PATHNAME:
    case ERROR_FILENAME_EXCED_RANGE: code = DISK_INVALID; break;
    case ERROR_NOT_SUPPORTED:
    case ERROR_INVALID_FUNCTION: code = DISK_UNSUPPORTED; break;
    default: code = DISK_FAILED; break;
  }
  return disk_result_of(code, (uint32_t)error);
}

/* A regular single-link file or a folder, on the open handle. */
static disk_result inspect(HANDLE handle, const disk_identity* expected, disk_info* info) {
  BY_HANDLE_FILE_INFORMATION about;
  if (GetFileType(handle) != FILE_TYPE_DISK) return disk_result_of(DISK_CHANGED, 0);
  if (!GetFileInformationByHandle(handle, &about)) return from_error(GetLastError());
  if (about.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE)) return disk_result_of(DISK_CHANGED, 0);
  info->directory = (about.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
  if (!info->directory && about.nNumberOfLinks != 1) return disk_result_of(DISK_CHANGED, 0);
  info->identity.dev = about.dwVolumeSerialNumber;
  info->identity.ino = ((uint64_t)about.nFileIndexHigh << 32) | about.nFileIndexLow;
  info->size = info->directory ? 0 : (((uint64_t)about.nFileSizeHigh << 32) | about.nFileSizeLow);
  if (expected && (expected->dev != info->identity.dev || expected->ino != info->identity.ino)) return disk_result_of(DISK_CHANGED, 0);
  return disk_result_of(DISK_OK, 0);
}

/* FAT and exFAT make up a file's id from where it is, so a move changes it, and they keep no owners. */
static disk_result check_volume(HANDLE handle) {
  const DWORD need = FILE_SUPPORTS_OPEN_BY_FILE_ID | FILE_PERSISTENT_ACLS;
  DWORD flags = 0;
  if (!GetVolumeInformationByHandleW(handle, NULL, 0, NULL, NULL, &flags, NULL, 0)) return from_error(GetLastError());
  return (flags & need) == need ? disk_result_of(DISK_OK, 0) : disk_result_of(DISK_UNSUPPORTED, 0);
}

disk_result disk_verify_volume(const wchar_t* path) {
  disk_info info;
  disk_result r;
  HANDLE handle = CreateFileW(path, FILE_READ_ATTRIBUTES, SHARE_ALL, NULL, OPEN_EXISTING, OPEN_ITEM, NULL);
  if (handle == INVALID_HANDLE_VALUE) return from_error(GetLastError());
  r = inspect(handle, NULL, &info);
  if (r.code == DISK_OK) r = check_volume(handle);
  if (!CloseHandle(handle) && r.code == DISK_OK) r = from_error(GetLastError());
  return r;
}

static disk_result inspect_path(const wchar_t* path, disk_identity expected, bool volume) {
  disk_info info;
  disk_result r;
  HANDLE handle = CreateFileW(path, FILE_READ_ATTRIBUTES, SHARE_ALL, NULL, OPEN_EXISTING, OPEN_ITEM, NULL);
  if (handle == INVALID_HANDLE_VALUE) return from_error(GetLastError());
  r = inspect(handle, &expected, &info);
  if (r.code == DISK_OK && volume) r = check_volume(handle);
  if (!CloseHandle(handle) && r.code == DISK_OK) r = from_error(GetLastError());
  return r;
}

disk_result disk_move_exclusive(const wchar_t* source, const wchar_t* target, disk_identity expected) {
  disk_result r = inspect_path(source, expected, true);
  if (r.code != DISK_OK) return r;
  /* The system calls a move onto the item's own name, or that name in another case, a success. */
  if (inspect_path(target, expected, false).code == DISK_OK) return disk_result_of(DISK_EXISTS, 0);
  /* No flags: no replacement, and no copy to another volume. */
  if (!MoveFileExW(source, target, 0)) return from_error(GetLastError());
  /* The source could have been swapped between the check and the move. The caller reinspects both ends. */
  r = inspect_path(target, expected, false);
  return r.code == DISK_MISSING ? disk_result_of(DISK_CHANGED, r.system) : r;
}

/* The current user, and a protected DACL that grants only them. */
typedef struct {
  TOKEN_USER* user;
  ACL* acl;
  SECURITY_DESCRIPTOR descriptor;
  SECURITY_ATTRIBUTES attributes;
} owner_only;

static disk_result load_user(TOKEN_USER** user) {
  HANDLE token = NULL;
  DWORD size = 0;
  disk_result r = disk_result_of(DISK_OK, 0);
  *user = NULL;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return from_error(GetLastError());
  if (!GetTokenInformation(token, TokenUser, NULL, 0, &size) && GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
    r = from_error(GetLastError());
  } else if ((*user = (TOKEN_USER*)calloc(1, size)) == NULL) {
    r = disk_result_of(DISK_FAILED, ERROR_NOT_ENOUGH_MEMORY);
  } else if (!GetTokenInformation(token, TokenUser, *user, size, &size)) {
    r = from_error(GetLastError());
    free(*user);
    *user = NULL;
  }
  CloseHandle(token);
  return r;
}

static void owner_only_free(owner_only* o) {
  free(o->acl);
  free(o->user);
  o->acl = NULL;
  o->user = NULL;
}

static disk_result owner_only_init(owner_only* o, bool directory) {
  DWORD size;
  disk_result r;
  o->acl = NULL;
  r = load_user(&o->user);
  if (r.code != DISK_OK) return r;
  size = (DWORD)(sizeof(ACL) + sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD)) + GetLengthSid(o->user->User.Sid);
  size = (size + 3u) & ~3u;
  o->acl = (ACL*)calloc(1, size);
  if (!o->acl) {
    owner_only_free(o);
    return disk_result_of(DISK_FAILED, ERROR_NOT_ENOUGH_MEMORY);
  }
  if (!InitializeAcl(o->acl, size, ACL_REVISION) ||
      !AddAccessAllowedAceEx(o->acl, ACL_REVISION, directory ? OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE : 0, FILE_ALL_ACCESS, o->user->User.Sid) ||
      !InitializeSecurityDescriptor(&o->descriptor, SECURITY_DESCRIPTOR_REVISION) ||
      !SetSecurityDescriptorOwner(&o->descriptor, o->user->User.Sid, FALSE) ||
      !SetSecurityDescriptorDacl(&o->descriptor, TRUE, o->acl, FALSE) ||
      !SetSecurityDescriptorControl(&o->descriptor, SE_DACL_PROTECTED, SE_DACL_PROTECTED)) {
    r = from_error(GetLastError());
    owner_only_free(o);
    return r;
  }
  o->attributes.nLength = sizeof(SECURITY_ATTRIBUTES);
  o->attributes.lpSecurityDescriptor = &o->descriptor;
  o->attributes.bInheritHandle = FALSE;
  return disk_result_of(DISK_OK, 0);
}

/* Owner, protection and the single full-control grant, read from the open handle. */
static disk_result check_private(HANDLE handle, bool directory) {
  TOKEN_USER* user = NULL;
  SECURITY_DESCRIPTOR* descriptor = NULL;
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  ACL_SIZE_INFORMATION size;
  ACL* acl = NULL;
  PSID owner = NULL;
  void* entry = NULL;
  DWORD revision = 0;
  DWORD error;
  disk_result r = load_user(&user);
  if (r.code != DISK_OK) return r;
  error = GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, NULL, &acl, NULL, (PSECURITY_DESCRIPTOR*)&descriptor);
  if (error != ERROR_SUCCESS) {
    r = from_error(error);
  } else if (!GetSecurityDescriptorControl(descriptor, &control, &revision) || (acl && !GetAclInformation(acl, &size, sizeof(size), AclSizeInformation)) || (acl && size.AceCount == 1 && !GetAce(acl, 0, &entry))) {
    r = from_error(GetLastError());
  } else {
    const ACCESS_ALLOWED_ACE* ace = (const ACCESS_ALLOWED_ACE*)entry;
    const BYTE inherit = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
    /* No DACL at all means everyone. */
    bool fine = owner && EqualSid(owner, user->User.Sid) && (control & SE_DACL_PROTECTED) && ace &&
                ace->Header.AceType == ACCESS_ALLOWED_ACE_TYPE && (ace->Mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS &&
                (directory ? (ace->Header.AceFlags & ~inherit) == 0 : ace->Header.AceFlags == 0) &&
                EqualSid((PSID)&ace->SidStart, user->User.Sid);
    if (!fine) r = disk_result_of(DISK_NOT_PRIVATE, 0);
  }
  if (descriptor) LocalFree(descriptor);
  free(user);
  return r;
}

/* Closes on every path; a failed close is a failure, because the write may not have landed. */
static disk_result finish(HANDLE handle, disk_result r) {
  if (!CloseHandle(handle) && r.code == DISK_OK) return from_error(GetLastError());
  return r;
}

/* An item left behind by a failure here stays as it is: only recovery that can prove whose it is removes it. */
disk_result disk_create_private_dir(const wchar_t* path, disk_info* info) {
  owner_only security;
  HANDLE handle;
  disk_result r = owner_only_init(&security, true);
  if (r.code != DISK_OK) return r;
  if (!CreateDirectoryW(path, &security.attributes)) r = from_error(GetLastError());
  owner_only_free(&security);
  if (r.code != DISK_OK) return r;
  handle = CreateFileW(path, FILE_READ_ATTRIBUTES | READ_CONTROL, SHARE_ALL, NULL, OPEN_EXISTING, OPEN_ITEM, NULL);
  if (handle == INVALID_HANDLE_VALUE) return from_error(GetLastError());
  r = inspect(handle, NULL, info);
  if (r.code == DISK_OK && !info->directory) r = disk_result_of(DISK_CHANGED, 0);
  if (r.code == DISK_OK) r = check_private(handle, true);
  return finish(handle, r);
}

disk_result disk_create_private_stage(const wchar_t* path, disk_info* info) {
  owner_only security;
  HANDLE handle;
  disk_result r = owner_only_init(&security, false);
  if (r.code != DISK_OK) return r;
  handle = CreateFileW(path, GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL, 0, &security.attributes, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (handle == INVALID_HANDLE_VALUE) r = from_error(GetLastError());
  owner_only_free(&security);
  if (r.code != DISK_OK) return r;
  r = inspect(handle, NULL, info);
  if (r.code == DISK_OK && (info->directory || info->size != 0)) r = disk_result_of(DISK_CHANGED, 0);
  if (r.code == DISK_OK) r = check_private(handle, false);
  if (r.code == DISK_OK && !FlushFileBuffers(handle)) r = from_error(GetLastError());
  return finish(handle, r);
}

disk_result disk_write_private_stage(const wchar_t* path, disk_identity expected, const uint8_t* bytes, size_t length, disk_info* info) {
  size_t done = 0;
  disk_result r;
  /* No sharing: nobody else reads or replaces the file between the checks and the last byte. */
  HANDLE handle = CreateFileW(path, GENERIC_WRITE | FILE_READ_ATTRIBUTES | READ_CONTROL, 0, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, NULL);
  if (handle == INVALID_HANDLE_VALUE) return from_error(GetLastError());
  r = inspect(handle, &expected, info);
  if (r.code == DISK_OK && (info->directory || info->size != 0)) r = disk_result_of(DISK_CHANGED, 0);
  if (r.code == DISK_OK) r = check_private(handle, false);
  while (r.code == DISK_OK && done < length) {
    DWORD wrote = 0;
    DWORD part = length - done > 1024 * 1024 ? 1024 * 1024 : (DWORD)(length - done);
    if (!WriteFile(handle, bytes + done, part, &wrote, NULL)) r = from_error(GetLastError());
    else if (wrote == 0) r = disk_result_of(DISK_FAILED, ERROR_WRITE_FAULT);
    else done += wrote;
  }
  if (r.code == DISK_OK && !FlushFileBuffers(handle)) r = from_error(GetLastError());
  if (r.code == DISK_OK) r = inspect(handle, &expected, info);
  if (r.code == DISK_OK && info->size != length) r = disk_result_of(DISK_FAILED, 0);
  return finish(handle, r);
}

disk_result disk_verify_private(const wchar_t* path, const disk_identity* expected, disk_info* info) {
  disk_result r;
  HANDLE handle = CreateFileW(path, FILE_READ_ATTRIBUTES | READ_CONTROL, SHARE_ALL, NULL, OPEN_EXISTING, OPEN_ITEM, NULL);
  if (handle == INVALID_HANDLE_VALUE) return from_error(GetLastError());
  r = inspect(handle, expected, info);
  if (r.code == DISK_OK) r = check_private(handle, info->directory);
  return finish(handle, r);
}
