/* Registration and argument checks. The module exports typed disk operations and nothing else. */
#define NAPI_VERSION 8
#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "disk.h"

#define MAX_PATH_UNITS 32000

static napi_value refuse(napi_env env, disk_result r) {
  static const char* const names[] = {"OK", "EINVAL", "EEXIST", "EBUSY", "EACCES", "ENOENT", "ECHANGED", "ENOTPRIVATE", "EXDEV", "ENOTSUP", "EIO"};
  char text[96];
  napi_value code, message, error, system;
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) != napi_ok || pending) return NULL;
  /* Fixed words and the system's number: never a path. */
  snprintf(text, sizeof(text), DISK_MARK ": %s (%lu)", names[r.code], (unsigned long)r.system);
  if (napi_create_string_utf8(env, names[r.code], NAPI_AUTO_LENGTH, &code) != napi_ok ||
      napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &message) != napi_ok ||
      napi_create_error(env, code, message, &error) != napi_ok ||
      napi_create_uint32(env, r.system, &system) != napi_ok ||
      napi_set_named_property(env, error, "system", system) != napi_ok) {
    napi_throw_error(env, "EIO", DISK_MARK);
    return NULL;
  }
  napi_throw(env, error);
  return NULL;
}

static napi_value invalid(napi_env env) { return refuse(env, disk_result_of(DISK_INVALID, 0)); }

/* Whole, absolute and already normalised: no empty, "." or ".." part, no trailing separator. */
static bool usable(const char16_t* s, size_t length) {
  size_t i, start;
#ifdef _WIN32
  const char16_t separator = '\\';
  size_t root = 0;
  if (length >= 4 && s[0] == '\\' && s[1] == '\\' && s[2] == '?' && s[3] == '\\') root = 4;
  if (length >= root + 4 && s[root] == '\\' && s[root + 1] == '\\') return false; /* no network or device paths after a prefix */
  if (length < root + 4) return false;
  if (!((s[root] >= 'A' && s[root] <= 'Z') || (s[root] >= 'a' && s[root] <= 'z')) || s[root + 1] != ':' || s[root + 2] != '\\') return false;
  start = root + 3;
#else
  const char16_t separator = '/';
  if (length < 2 || s[0] != '/') return false;
  start = 1;
#endif
  for (i = 0; i < length; i++) {
    if (s[i] == 0) return false;
    if (s[i] >= 0xD800 && s[i] <= 0xDFFF) { /* half a pair would be changed on the way to the system */
      if (s[i] > 0xDBFF || i + 1 >= length || s[i + 1] < 0xDC00 || s[i + 1] > 0xDFFF) return false;
      i++;
    }
  }
  for (i = start; i <= length; i++) {
    if (i == length || s[i] == separator) {
      size_t part = i - start;
      if (part == 0 || (part == 1 && s[start] == '.') || (part == 2 && s[start] == '.' && s[start + 1] == '.')) return false;
#ifdef _WIN32
      if (s[i - 1] == '.' || s[i - 1] == ' ') return false; /* Windows drops these */
#endif
      start = i + 1;
    }
#ifdef _WIN32
    else if (s[i] == '/' || s[i] == ':') return false; /* a colon names an alternate stream */
#endif
  }
  return true;
}

/* A path the caller frees, or NULL. On Windows it gets the \\?\ prefix, which lifts the 260-character limit. The system
   then takes the path as it is, which is right only because usable() has refused everything it would have tidied up. */
static disk_char* path_from(napi_env env, napi_value value) {
  napi_valuetype type;
  size_t length = 0;
  char16_t* wide;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_string) return NULL;
  if (napi_get_value_string_utf16(env, value, NULL, 0, &length) != napi_ok || length == 0 || length > MAX_PATH_UNITS) return NULL;
  wide = (char16_t*)calloc(length + 5, sizeof(char16_t));
  if (!wide) return NULL;
  if (napi_get_value_string_utf16(env, value, wide, length + 1, &length) != napi_ok || !usable(wide, length)) {
    free(wide);
    return NULL;
  }
#ifdef _WIN32
  if (wide[0] != '\\') {
    static const wchar_t prefix[4] = {'\\', '\\', '?', '\\'};
    memmove(wide + 4, wide, (length + 1) * sizeof(char16_t));
    memcpy(wide, prefix, sizeof(prefix));
  }
  return (disk_char*)wide;
#else
  {
    char* utf8 = NULL;
    size_t bytes = 0;
    free(wide);
    if (napi_get_value_string_utf8(env, value, NULL, 0, &bytes) != napi_ok) return NULL;
    utf8 = (char*)calloc(bytes + 1, 1);
    if (utf8 && napi_get_value_string_utf8(env, value, utf8, bytes + 1, &bytes) != napi_ok) {
      free(utf8);
      utf8 = NULL;
    }
    return utf8;
  }
#endif
}

static bool number_from(napi_env env, napi_value object, const char* name, uint64_t* out) {
  napi_value value;
  napi_valuetype type;
  bool own = false, lossless = false;
  int64_t number = 0;
  napi_value key;
  if (napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &key) != napi_ok) return false;
  if (napi_has_own_property(env, object, key, &own) != napi_ok || !own) return false;
  if (napi_get_property(env, object, key, &value) != napi_ok || napi_typeof(env, value, &type) != napi_ok || type != napi_bigint) return false;
  /* Signed, as Node gives them: an id of 2^63 or more arrives negative. */
  if (napi_get_value_bigint_int64(env, value, &number, &lossless) != napi_ok || !lossless) return false;
  *out = (uint64_t)number;
  return true;
}

/* { dev, ino } as fs.stat gives them with { bigint: true }. */
static bool identity_from(napi_env env, napi_value value, disk_identity* out) {
  napi_valuetype type;
  if (napi_typeof(env, value, &type) != napi_ok || type != napi_object) return false;
  return number_from(env, value, "dev", &out->dev) && number_from(env, value, "ino", &out->ino);
}

/* The arguments, or false when there are not between least and most of them. */
static bool arguments(napi_env env, napi_callback_info info, size_t least, size_t most, napi_value* argv, size_t* count) {
  size_t given = most;
  if (napi_get_cb_info(env, info, &given, argv, NULL, NULL) != napi_ok) return false;
  *count = given;
  return given >= least && given <= most;
}

static napi_value VerifyVolume(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t count;
  disk_char* path;
  disk_result r = disk_result_of(DISK_INVALID, 0);
  if (!arguments(env, info, 1, 1, argv, &count)) return invalid(env);
  path = path_from(env, argv[0]);
  if (path) r = disk_verify_volume(path);
  free(path);
  return r.code == DISK_OK ? NULL : refuse(env, r);
}

static napi_value MoveExclusive(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t count;
  disk_identity expected;
  disk_char *source, *target;
  disk_result r = disk_result_of(DISK_INVALID, 0);
  if (!arguments(env, info, 3, 3, argv, &count) || !identity_from(env, argv[2], &expected)) return invalid(env);
  source = path_from(env, argv[0]);
  target = path_from(env, argv[1]);
  if (source && target) r = disk_move_exclusive(source, target, expected);
  free(source);
  free(target);
  return r.code == DISK_OK ? NULL : refuse(env, r);
}

#ifdef _WIN32
/* Numbers as Node would give them for the same item. */
static napi_value describe(napi_env env, const disk_info* about) {
  napi_value out, value;
  if (napi_create_object(env, &out) != napi_ok ||
      napi_create_bigint_int64(env, (int64_t)about->identity.dev, &value) != napi_ok || napi_set_named_property(env, out, "dev", value) != napi_ok ||
      napi_create_bigint_int64(env, (int64_t)about->identity.ino, &value) != napi_ok || napi_set_named_property(env, out, "ino", value) != napi_ok ||
      napi_create_bigint_int64(env, (int64_t)about->size, &value) != napi_ok || napi_set_named_property(env, out, "size", value) != napi_ok ||
      napi_get_boolean(env, about->directory, &value) != napi_ok || napi_set_named_property(env, out, "directory", value) != napi_ok) {
    return refuse(env, disk_result_of(DISK_FAILED, 0));
  }
  return out;
}

static napi_value CreatePrivateDir(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  size_t count;
  disk_info about = {0};
  disk_result r = disk_result_of(DISK_INVALID, 0);
  disk_char* path;
  if (!arguments(env, info, 1, 1, argv, &count)) return invalid(env);
  path = path_from(env, argv[0]);
  if (path) r = disk_create_private_dir(path, &about);
  free(path);
  return r.code == DISK_OK ? describe(env, &about) : refuse(env, r);
}

/* (path) makes the empty stage. (path, identity, bytes) fills the stage with that identity, once. */
static napi_value WritePrivateStage(napi_env env, napi_callback_info info) {
  napi_value argv[3];
  size_t count;
  disk_identity expected;
  disk_info about = {0};
  disk_result r = disk_result_of(DISK_INVALID, 0);
  disk_char* path;
  void* bytes = NULL;
  size_t length = 0;
  if (!arguments(env, info, 1, 3, argv, &count) || count == 2) return invalid(env);
  if (count == 3) {
    napi_typedarray_type type;
    bool typed = false;
    if (!identity_from(env, argv[1], &expected)) return invalid(env);
    if (napi_is_typedarray(env, argv[2], &typed) != napi_ok || !typed) return invalid(env);
    if (napi_get_typedarray_info(env, argv[2], &type, &length, &bytes, NULL, NULL) != napi_ok || type != napi_uint8_array || length == 0) return invalid(env);
  }
  path = path_from(env, argv[0]);
  if (path) r = count == 1 ? disk_create_private_stage(path, &about) : disk_write_private_stage(path, expected, (const uint8_t*)bytes, length, &about);
  free(path);
  return r.code == DISK_OK ? describe(env, &about) : refuse(env, r);
}

static napi_value VerifyPrivate(napi_env env, napi_callback_info info) {
  napi_value argv[2];
  size_t count;
  disk_identity expected;
  disk_info about = {0};
  disk_result r = disk_result_of(DISK_INVALID, 0);
  disk_char* path;
  if (!arguments(env, info, 1, 2, argv, &count)) return invalid(env);
  if (count == 2 && !identity_from(env, argv[1], &expected)) return invalid(env);
  path = path_from(env, argv[0]);
  if (path) r = disk_verify_private(path, count == 2 ? &expected : NULL, &about);
  free(path);
  return r.code == DISK_OK ? describe(env, &about) : refuse(env, r);
}
#endif

NAPI_MODULE_INIT() {
  static const struct {
    const char* name;
    napi_callback call;
  } operations[] = {
      {"moveExclusive", MoveExclusive},
      {"verifyVolume", VerifyVolume},
#ifdef _WIN32
      {"createPrivateDir", CreatePrivateDir},
      {"writePrivateStage", WritePrivateStage},
      {"verifyPrivate", VerifyPrivate},
#endif
  };
  size_t i;
  for (i = 0; i < sizeof(operations) / sizeof(operations[0]); i++) {
    napi_value call;
    if (napi_create_function(env, operations[i].name, NAPI_AUTO_LENGTH, operations[i].call, NULL, &call) != napi_ok ||
        napi_set_named_property(env, exports, operations[i].name, call) != napi_ok) {
      napi_throw_error(env, "EIO", DISK_MARK);
      return NULL;
    }
  }
  return exports;
}
