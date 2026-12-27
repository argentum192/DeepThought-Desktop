// PaperGrader.exe - native Windows x64 Win32 GUI launcher and tray supervisor.
// Build-time only dependencies: MSVC + Windows SDK (/MT static CRT).
// Pure Win32 runtime: no shell subprocess tools are used for startup or health checks.

#define UNICODE
#define _UNICODE
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <shellapi.h>

#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cwchar>
#include <cwctype>
#include <filesystem>
#include <string>
#include <system_error>
#include <vector>

#ifndef PG_DESKTOP_VERSION
#define PG_DESKTOP_VERSION "3.0.0-rc.1"
#endif
#define PG_WIDEN2(x) L##x
#define PG_WIDEN(x) PG_WIDEN2(x)

#pragma comment(lib, "ws2_32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "kernel32.lib")

namespace {

constexpr int kDefaultPort = 4318;
constexpr UINT kTrayCallbackMessage = WM_APP + 101;
constexpr int kMenuOpen = 1001;
constexpr int kMenuExit = 1002;
const wchar_t* const kVersionWide = PG_WIDEN(PG_DESKTOP_VERSION);

std::wstring g_launcherLogPath;
std::wstring g_serviceLogPath;
HWND g_supervisorHwnd = nullptr;

std::wstring LowerCopy(std::wstring s) {
  for (wchar_t& c : s) c = static_cast<wchar_t>(std::towlower(c));
  return s;
}

std::wstring ReplaceSlash(std::wstring s) {
  for (wchar_t& c : s) {
    if (c == L'/') c = L'\\';
  }
  return s;
}

std::wstring NormalizePathCmp(const std::wstring& raw) {
  std::wstring s = ReplaceSlash(std::filesystem::path(raw).lexically_normal().wstring());
  while (s.size() > 3 && s.back() == L'\\') s.pop_back();
  return LowerCopy(s);
}

std::string WideToUtf8(const std::wstring& w) {
  if (w.empty()) return "";
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
  if (n <= 0) return "";
  std::string out(static_cast<size_t>(n), '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), out.data(), n, nullptr, nullptr);
  return out;
}

void AppendUtf8CodePoint(std::string& out, unsigned int cp) {
  if (cp <= 0x7F) {
    out.push_back(static_cast<char>(cp));
  } else if (cp <= 0x7FF) {
    out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0xFFFF) {
    out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else {
    out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  }
}

std::wstring Utf8ToWide(const std::string& s) {
  if (s.empty()) return L"";
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
  if (n <= 0) {
    int an = MultiByteToWideChar(CP_ACP, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring out(static_cast<size_t>(an > 0 ? an : 0), L'\0');
    if (an > 0) MultiByteToWideChar(CP_ACP, 0, s.data(), static_cast<int>(s.size()), out.data(), an);
    return out;
  }
  std::wstring out(static_cast<size_t>(n), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n);
  return out;
}

std::wstring SanitizeLogLine(std::wstring s) {
  size_t pos = 0;
  while ((pos = s.find(L"://", pos)) != std::wstring::npos) {
    size_t authStart = pos + 3;
    size_t at = s.find(L'@', authStart);
    size_t slash = s.find(L'/', authStart);
    if (at != std::wstring::npos && (slash == std::wstring::npos || at < slash) && at - authStart > 0) {
      s.replace(authStart, at - authStart, L"***:***");
      pos = authStart + 8;
    } else {
      pos = authStart;
    }
  }
  return s;
}

void AppendLog(const std::wstring& line) {
  if (g_launcherLogPath.empty()) return;
  SECURITY_ATTRIBUTES sa{};
  sa.nLength = sizeof(sa);
  sa.bInheritHandle = FALSE;
  HANDLE h = CreateFileW(g_launcherLogPath.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                         OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return;
  SYSTEMTIME st{};
  GetLocalTime(&st);
  wchar_t prefix[64]{};
  swprintf_s(prefix, sizeof(prefix) / sizeof(wchar_t), L"[%04d-%02d-%02d %02d:%02d:%02d] ", st.wYear, st.wMonth,
             st.wDay, st.wHour, st.wMinute, st.wSecond);
  std::string bytes = WideToUtf8(std::wstring(prefix) + SanitizeLogLine(line) + L"\r\n");
  DWORD written = 0;
  if (!bytes.empty()) WriteFile(h, bytes.data(), static_cast<DWORD>(bytes.size()), &written, nullptr);
  CloseHandle(h);
}

void WriteStderrText(const std::wstring& text) {
  HANDLE h = GetStdHandle(STD_ERROR_HANDLE);
  if (h && h != INVALID_HANDLE_VALUE) {
    std::string u = WideToUtf8(text + L"\r\n");
    DWORD w = 0;
    WriteFile(h, u.data(), static_cast<DWORD>(u.size()), &w, nullptr);
  }
}

void WriteStdoutText(const std::string& text) {
  HANDLE h = GetStdHandle(STD_OUTPUT_HANDLE);
  if (h && h != INVALID_HANDLE_VALUE) {
    DWORD w = 0;
    WriteFile(h, text.data(), static_cast<DWORD>(text.size()), &w, nullptr);
  }
}

std::wstring WinErrText(DWORD code) {
  LPWSTR buf = nullptr;
  DWORD n = FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
                               FORMAT_MESSAGE_IGNORE_INSERTS,
                           nullptr, code, MAKELANGID(LANG_NEUTRAL, SUBLANG_DEFAULT),
                           reinterpret_cast<LPWSTR>(&buf), 0, nullptr);
  std::wstring out = n > 0 && buf ? std::wstring(buf, n) : std::to_wstring(code);
  if (buf) LocalFree(buf);
  while (!out.empty() && (out.back() == L'\r' || out.back() == L'\n' || out.back() == L' ')) out.pop_back();
  return out;
}

bool FileExistsW(const std::wstring& p) {
  DWORD attr = GetFileAttributesW(p.c_str());
  return attr != INVALID_FILE_ATTRIBUTES && !(attr & FILE_ATTRIBUTE_DIRECTORY);
}

std::wstring GetSelfDir() {
  std::vector<wchar_t> buf(512, L'\0');
  for (;;) {
    DWORD n = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
    if (n == 0) return L"C:\\";
    if (n < buf.size() - 1) {
      buf.resize(n);
      break;
    }
    buf.assign(buf.size() * 2, L'\0');
  }
  return std::filesystem::path(std::wstring(buf.begin(), buf.end())).parent_path().wstring();
}

std::wstring GetLocalAppDataDir() {
  wchar_t buf[32768]{};
  DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", buf, 32768);
  if (n > 0 && n < 32768) return std::wstring(buf, n);
  n = GetEnvironmentVariableW(L"USERPROFILE", buf, 32768);
  if (n > 0 && n < 32768) return std::filesystem::path(std::wstring(buf, n)).append(L"AppData\\Local").wstring();
  return L"C:\\Users\\Public\\AppData\\Local";
}

std::wstring GetEnvVar(const wchar_t* name, const std::wstring& fallback = L"") {
  wchar_t buf[32768]{};
  DWORD n = GetEnvironmentVariableW(name, buf, 32768);
  if (n == 0 || n >= 32768) return fallback;
  return std::wstring(buf, n);
}

bool EnvTruthy(const wchar_t* name) {
  std::wstring v = LowerCopy(GetEnvVar(name));
  return !v.empty() && v != L"0" && v != L"false";
}

std::string FnvHashHexUtf8(const std::wstring& normalizedKey) {
  std::string u8 = WideToUtf8(normalizedKey);
  uint64_t h = UINT64_C(0xcbf29ce484222325);
  for (unsigned char b : u8) {
    h ^= static_cast<uint64_t>(b);
    h *= UINT64_C(0x100000001b3);
  }
  char out[32]{};
  snprintf(out, sizeof(out), "%016llx", static_cast<unsigned long long>(h));
  return std::string(out);
}

// ---------------- Minimal JSON reader for flat health / pipe / record JSON ----------------

const char* SkipWs(const char* p) {
  while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') ++p;
  return p;
}

bool ParseHex4(const char* p, unsigned int& out) {
  unsigned int v = 0;
  for (int i = 0; i < 4; ++i) {
    char c = p[i];
    v <<= 4;
    if (c >= '0' && c <= '9')
      v |= static_cast<unsigned int>(c - '0');
    else if (c >= 'a' && c <= 'f')
      v |= static_cast<unsigned int>(c - 'a' + 10);
    else if (c >= 'A' && c <= 'F')
      v |= static_cast<unsigned int>(c - 'A' + 10);
    else
      return false;
  }
  out = v;
  return true;
}

bool ParseJsonString(const char*& p, std::string& out) {
  out.clear();
  if (*p != '"') return false;
  ++p;
  while (*p) {
    char c = *p++;
    if (c == '"') return true;
    if (c == '\\') {
      char esc = *p++;
      if (!esc) return false;
      switch (esc) {
        case '"': out.push_back('"'); break;
        case '\\': out.push_back('\\'); break;
        case '/': out.push_back('/'); break;
        case 'b': out.push_back('\b'); break;
        case 'f': out.push_back('\f'); break;
        case 'n': out.push_back('\n'); break;
        case 'r': out.push_back('\r'); break;
        case 't': out.push_back('\t'); break;
        case 'u': {
          unsigned int cp = 0;
          if (!ParseHex4(p, cp)) return false;
          p += 4;
          if (cp >= 0xD800 && cp <= 0xDBFF && p[0] == '\\' && p[1] == 'u') {
            unsigned int lo = 0;
            if (ParseHex4(p + 2, lo) && lo >= 0xDC00 && lo <= 0xDFFF) {
              p += 6;
              cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
            }
          }
          AppendUtf8CodePoint(out, cp);
          break;
        }
        default: return false;
      }
    } else {
      out.push_back(c);
    }
  }
  return false;
}

bool SkipJsonValue(const char*& p, int depth) {
  if (depth > 32) return false;
  p = SkipWs(p);
  if (*p == '"') {
    std::string s;
    return ParseJsonString(p, s);
  }
  if (*p == '{') {
    ++p;
    p = SkipWs(p);
    if (*p == '}') { ++p; return true; }
    for (;;) {
      std::string k;
      if (!ParseJsonString(p, k)) return false;
      p = SkipWs(p);
      if (*p != ':') return false;
      ++p;
      if (!SkipJsonValue(p, depth + 1)) return false;
      p = SkipWs(p);
      if (*p == ',') { ++p; p = SkipWs(p); continue; }
      if (*p == '}') { ++p; return true; }
      return false;
    }
  }
  if (*p == '[') {
    ++p;
    p = SkipWs(p);
    if (*p == ']') { ++p; return true; }
    for (;;) {
      if (!SkipJsonValue(p, depth + 1)) return false;
      p = SkipWs(p);
      if (*p == ',') { ++p; continue; }
      if (*p == ']') { ++p; return true; }
      return false;
    }
  }
  const char* start = p;
  while (*p && *p != ',' && *p != '}' && *p != ']' && *p != ' ' && *p != '\t' && *p != '\r' && *p != '\n') ++p;
  if (p == start) return false;
  std::string tok(start, p - start);
  return tok == "true" || tok == "false" || tok == "null" || tok[0] == '-' || (tok[0] >= '0' && tok[0] <= '9');
}

bool FindJsonField(const std::string& json, const std::string& key, std::string& rawOut) {
  const char* p = SkipWs(json.c_str());
  if (*p != '{') return false;
  ++p;
  for (;;) {
    p = SkipWs(p);
    if (*p == '}' || !*p) return false;
    std::string k;
    if (!ParseJsonString(p, k)) return false;
    p = SkipWs(p);
    if (*p != ':') return false;
    ++p;
    p = SkipWs(p);
    const char* start = p;
    if (!SkipJsonValue(p, 0)) return false;
    if (k == key) {
      rawOut.assign(start, p - start);
      return true;
    }
    p = SkipWs(p);
    if (*p == ',') { ++p; continue; }
    return false;
  }
}

bool JsonGetString(const std::string& j, const std::string& k, std::wstring& outWide) {
  std::string raw, val;
  if (!FindJsonField(j, k, raw)) return false;
  const char* p = raw.c_str();
  if (!ParseJsonString(p, val)) return false;
  outWide = Utf8ToWide(val);
  return true;
}

bool JsonGetInt(const std::string& j, const std::string& k, long long& outVal) {
  std::string raw;
  if (!FindJsonField(j, k, raw)) return false;
  try {
    size_t idx = 0;
    long long v = std::stoll(raw, &idx);
    if (idx == 0) return false;
    outVal = v;
    return true;
  } catch (...) {
    return false;
  }
}

bool JsonGetBool(const std::string& j, const std::string& k, bool& outVal) {
  std::string raw;
  if (!FindJsonField(j, k, raw)) return false;
  if (raw == "true") { outVal = true; return true; }
  if (raw == "false") { outVal = false; return true; }
  return false;
}

bool ReadFileUtf8(const std::wstring& path, std::string& out) {
  out.clear();
  HANDLE h = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
                         FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  LARGE_INTEGER sz{};
  if (!GetFileSizeEx(h, &sz) || sz.QuadPart < 0 || sz.QuadPart > 1024 * 1024) {
    CloseHandle(h);
    return false;
  }
  DWORD toRead = static_cast<DWORD>(sz.QuadPart);
  out.resize(toRead, '\0');
  DWORD readBytes = 0;
  BOOL ok = toRead == 0 || ReadFile(h, out.data(), toRead, &readBytes, nullptr);
  CloseHandle(h);
  if (!ok) return false;
  out.resize(readBytes);
  return true;
}

int MajorVersionOf(const std::wstring& ver) {
  const wchar_t* p = ver.c_str();
  while (*p && !iswdigit(*p)) ++p;
  if (!*p) return -1;
  return _wtoi(p);
}

// ---------------- Loopback HTTP (Winsock2 direct, never proxied) ----------------

void EnsureWinsock() {
  static bool initialized = false;
  if (!initialized) {
    WSADATA data{};
    WSAStartup(MAKEWORD(2, 2), &data);
    initialized = true;
  }
}

struct HttpResult {
  bool connected = false;
  bool timedOut = false;
  int status = 0;
  std::string body;
};

HttpResult HttpGetLoopback(int port, const std::string& reqPath, int timeoutMs) {
  EnsureWinsock();
  HttpResult res{};
  SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (s == INVALID_SOCKET) return res;

  sockaddr_in addr{};
  addr.sin_family = AF_INET;
  addr.sin_port = htons(static_cast<u_short>(port));
  addr.sin_addr.s_addr = htonl(0x7F000001UL); // 127.0.0.1

  u_long nonBlock = 1;
  ioctlsocket(s, FIONBIO, &nonBlock);
  int rc = connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));
  if (rc != 0) {
    int werr = WSAGetLastError();
    if (werr != WSAEWOULDBLOCK && werr != WSAEINPROGRESS) {
      closesocket(s);
      return res;
    }
    fd_set wfds, efds;
    FD_ZERO(&wfds);
    FD_ZERO(&efds);
    FD_SET(s, &wfds);
    FD_SET(s, &efds);
    timeval tv{};
    tv.tv_sec = timeoutMs / 1000;
    tv.tv_usec = (timeoutMs % 1000) * 1000;
    int sel = select(0, nullptr, &wfds, &efds, &tv);
    if (sel <= 0) {
      closesocket(s);
      res.timedOut = true;
      return res;
    }
    int soErr = 0;
    int soLen = sizeof(soErr);
    getsockopt(s, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&soErr), &soLen);
    if (soErr != 0 || FD_ISSET(s, &efds)) {
      closesocket(s);
      return res;
    }
  }

  nonBlock = 0;
  ioctlsocket(s, FIONBIO, &nonBlock);
  DWORD tvMs = static_cast<DWORD>(timeoutMs);
  setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, reinterpret_cast<const char*>(&tvMs), sizeof(tvMs));
  setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, reinterpret_cast<const char*>(&tvMs), sizeof(tvMs));
  res.connected = true;

  std::string req = "GET " + reqPath + " HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\nAccept: application/json\r\n\r\n";
  size_t sentTotal = 0;
  while (sentTotal < req.size()) {
    int n = send(s, req.data() + sentTotal, static_cast<int>(req.size() - sentTotal), 0);
    if (n <= 0) break;
    sentTotal += static_cast<size_t>(n);
  }

  std::string resp;
  char buf[8192];
  for (;;) {
    int n = recv(s, buf, sizeof(buf), 0);
    if (n <= 0) {
      if (n < 0 && WSAGetLastError() == WSAETIMEDOUT) res.timedOut = true;
      break;
    }
    resp.append(buf, buf + n);
    if (resp.size() >= 262144) break;
  }
  closesocket(s);

  if (resp.size() >= 5 && resp.compare(0, 5, "HTTP/") == 0) {
    size_t sp = resp.find(' ');
    if (sp != std::string::npos) res.status = atoi(resp.c_str() + sp + 1);
  }
  size_t bodyPos = resp.find("\r\n\r\n");
  if (bodyPos != std::string::npos)
    res.body = resp.substr(bodyPos + 4);
  else {
    bodyPos = resp.find("\n\n");
    if (bodyPos != std::string::npos) res.body = resp.substr(bodyPos + 2);
  }
  return res;
}

// ---------------- Local named pipe control client ----------------

std::string SendPipeCommand(const std::wstring& pipeName, const std::string& commandLine, int timeoutMs) {
  EnsureWinsock();
  ULONGLONG deadline = GetTickCount64() + static_cast<ULONGLONG>(timeoutMs);
  HANDLE h = INVALID_HANDLE_VALUE;
  for (int attempt = 0; attempt < 3; ++attempt) {
    h = CreateFileW(pipeName.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h != INVALID_HANDLE_VALUE) break;
    DWORD err = GetLastError();
    if (err == ERROR_PIPE_BUSY) {
      WaitNamedPipeW(pipeName.c_str(), static_cast<DWORD>(timeoutMs > 0 ? timeoutMs : 1000));
      continue;
    }
    break;
  }
  if (h == INVALID_HANDLE_VALUE) return "";

  DWORD written = 0;
  size_t totalWritten = 0;
  while (totalWritten < commandLine.size()) {
    DWORD chunk = static_cast<DWORD>(commandLine.size() - totalWritten);
    if (!WriteFile(h, commandLine.data() + totalWritten, chunk, &written, nullptr) || written == 0) {
      CloseHandle(h);
      return "";
    }
    totalWritten += written;
  }

  std::string out;
  char buf[2048];
  for (;;) {
    if (out.find('\n') != std::string::npos) break;
    DWORD avail = 0;
    if (!PeekNamedPipe(h, nullptr, 0, nullptr, &avail, nullptr)) break;
    if (avail > 0) {
      DWORD toRead = avail > sizeof(buf) ? sizeof(buf) : avail;
      DWORD got = 0;
      if (ReadFile(h, buf, toRead, &got, nullptr) && got > 0) {
        out.append(buf, buf + got);
        if (out.size() > 65536) break;
        continue;
      }
      break;
    }
    if (GetTickCount64() >= deadline) break;
    Sleep(15);
  }
  CloseHandle(h);
  return out;
}

// ---------------- Instance ownership & health verification ----------------

enum class InstanceKind { Free, ReadyOwned, ForeignPort, OtherInstance, WaitingForRecord };

struct InspectResult {
  InstanceKind kind = InstanceKind::Free;
  std::wstring reason;
  std::wstring pipeName;
  std::wstring recordPath;
  std::wstring token;
  std::wstring installRoot;
  unsigned long pid = 0;
  HANDLE procHandle = nullptr;
};

struct InstancePaths {
  std::wstring hashHex;
  std::wstring pipeName;
  std::wstring recordPath;
  std::wstring windowClass;
  std::wstring supMutexName;
  std::wstring bootMutexName;
};

InstancePaths ComputePaths(const std::wstring& rootDir) {
  InstancePaths p;
  std::string h = FnvHashHexUtf8(NormalizePathCmp(rootDir));
  p.hashHex = Utf8ToWide(h);
  p.pipeName = L"\\\\.\\pipe\\GeminiPaperGrader_" + p.hashHex;
  p.recordPath = std::filesystem::path(GetLocalAppDataDir())
                     .append(L"GeminiPaperGraderDesktop\\instances")
                     .append(p.hashHex + L".json")
                     .wstring();
  p.windowClass = L"PGSupervisorWnd_" + p.hashHex;
  p.supMutexName = L"Local\\PGDesktopSup_" + p.hashHex;
  p.bootMutexName = L"Local\\PGDesktopBoot_" + p.hashHex;
  return p;
}

std::wstring ProcessImagePath(HANDLE hProc) {
  std::vector<wchar_t> buf(32768, L'\0');
  DWORD len = static_cast<DWORD>(buf.size());
  if (!QueryFullProcessImageNameW(hProc, 0, buf.data(), &len) || len == 0) return L"";
  buf.resize(len);
  return std::wstring(buf.begin(), buf.end());
}

bool CheckProcessCreationTimeNear(HANDLE hProc, long long expectedStartedAtMs, long long toleranceMs) {
  if (expectedStartedAtMs <= 0) return true;
  FILETIME ct{}, et{}, kt{}, ut{};
  if (!GetProcessTimes(hProc, &ct, &et, &kt, &ut)) return true;
  ULARGE_INTEGER ul{};
  ul.LowPart = ct.dwLowDateTime;
  ul.HighPart = ct.dwHighDateTime;
  long long unixMs = static_cast<long long>((ul.QuadPart / 10000ULL) - 11644473600000ULL);
  long long diff = unixMs - expectedStartedAtMs;
  if (diff < 0) diff = -diff;
  return diff <= toleranceMs;
}

InspectResult InspectInstance(const std::wstring& rootDir, DWORD startingChildPid = 0) {
  InspectResult r;
  InstancePaths paths = ComputePaths(rootDir);
  r.pipeName = paths.pipeName;
  r.recordPath = paths.recordPath;

  HttpResult hr = HttpGetLoopback(kDefaultPort, "/api/health", 700);
  if (!hr.connected) {
    r.kind = InstanceKind::Free;
    return r;
  }

  bool okFlag = false;
  std::wstring appName, platformName, versionStr;
  if (hr.status != 200 || !JsonGetBool(hr.body, "ok", okFlag) || !okFlag ||
      !JsonGetString(hr.body, "app", appName) || appName != L"gemini-paper-grader-desktop" ||
      !JsonGetString(hr.body, "platform", platformName) || platformName != L"win32") {
    r.kind = InstanceKind::ForeignPort;
    r.reason = L"端口 4318 已被其他软件占用（健康检查 app/platform 身份不匹配），拒绝误连其他服务。";
    return r;
  }
  JsonGetString(hr.body, "version", versionStr);
  int wantMajor = MajorVersionOf(kVersionWide);
  int gotMajor = MajorVersionOf(versionStr);
  if (versionStr.empty() || wantMajor < 0 || gotMajor != wantMajor) {
    r.kind = InstanceKind::OtherInstance;
    r.reason = L"端口 4318 正被版本不兼容的阅卷服务占用（占用版本 " + versionStr + L"，本程序版本 " +
               kVersionWide + L"）。请先退出原实例后再启动本安装目录。";
    return r;
  }

  std::string recordRaw;
  if (!ReadFileUtf8(r.recordPath, recordRaw)) {
    // HTTP starts before the child's atomic record rename. Only the supervisor
    // waiting for its own new process may retry an absent or previous record.
    r.kind = startingChildPid ? InstanceKind::WaitingForRecord : InstanceKind::OtherInstance;
    r.reason = L"端口 4318 已有阅卷服务响应，但未找到本安装目录对应的本地实例记录。它可能由另一目录、旧版脚本或外部方式启动；为保护成绩不会误连，请先退出原实例。";
    return r;
  }
  std::wstring recRoot, recToken, recPipe, recExec;
  long long pidNum = 0, startedAtMs = 0;
  if (!JsonGetString(recordRaw, "installRoot", recRoot) ||
      !JsonGetString(recordRaw, "token", recToken) || recToken.empty() ||
      !JsonGetInt(recordRaw, "pid", pidNum) || pidNum <= 0 ||
      !JsonGetString(recordRaw, "pipeName", recPipe)) {
    r.kind = InstanceKind::OtherInstance;
    r.reason = L"本地实例记录格式无效，无法确认 4318 服务归属当前安装目录，拒绝误连。";
    return r;
  }
  if (startingChildPid && pidNum != startingChildPid) {
    r.kind = InstanceKind::WaitingForRecord;
    return r;
  }
  JsonGetString(recordRaw, "execPath", recExec);
  JsonGetInt(recordRaw, "startedAtMs", startedAtMs);

  if (NormalizePathCmp(recRoot) != NormalizePathCmp(rootDir)) {
    r.kind = InstanceKind::OtherInstance;
    r.reason = L"端口 4318 正被另一安装目录的阅卷实例占用。\n当前程序目录：" + rootDir +
               L"\n占用实例目录：" + recRoot + L"\n请先在该实例托盘选择“退出服务”后再启动本实例。";
    return r;
  }
  if (recPipe != paths.pipeName) {
    r.kind = InstanceKind::OtherInstance;
    r.reason = L"本地实例记录中的控制通道与当前安装目录哈希不一致，拒绝连接其他管道。";
    return r;
  }

  r.pid = static_cast<unsigned long>(pidNum);
  r.token = recToken;
  r.installRoot = recRoot;

  HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, r.pid);
  if (!hProc) {
    r.kind = InstanceKind::OtherInstance;
    r.reason = L"本地实例记录指向的进程已不存在但 4318 端口仍被占用，请检查端口占用程序。";
    return r;
  }
  if (WaitForSingleObject(hProc, 0) != WAIT_TIMEOUT) {
    CloseHandle(hProc);
    r.kind = InstanceKind::OtherInstance;
    r.reason = L"实例记录中的服务进程已退出，端口状态异常。";
    return r;
  }

  std::wstring expectedImage = NormalizePathCmp(
      (std::filesystem::path(rootDir) / L"runtime" / L"node.exe").wstring());
  std::wstring actualImage = NormalizePathCmp(ProcessImagePath(hProc));
  if (expectedImage != actualImage || !CheckProcessCreationTimeNear(hProc, startedAtMs, 120000)) {
    CloseHandle(hProc);
    r.kind = InstanceKind::OtherInstance;
    r.reason = L"4318 服务的进程映像路径或启动时间与当前安装目录的运行时不一致，拒绝误连其他 Node 程序。";
    return r;
  }

  std::string statusResp = SendPipeCommand(r.pipeName, "STATUS " + WideToUtf8(r.token) + "\n", 1500);
  bool pipeOk = false, pipeAppPidOk = false;
  long long pipePid = 0, pipePort = 0;
  std::wstring pipeRoot;
  if (JsonGetBool(statusResp, "ok", pipeOk) && pipeOk &&
      JsonGetInt(statusResp, "pid", pipePid) && JsonGetInt(statusResp, "listenPort", pipePort) &&
      JsonGetString(statusResp, "installRoot", pipeRoot)) {
    pipeAppPidOk = (pipePid == pidNum && pipePort == kDefaultPort &&
                    NormalizePathCmp(pipeRoot) == NormalizePathCmp(rootDir));
  }
  if (!pipeAppPidOk) {
    CloseHandle(hProc);
    r.kind = InstanceKind::OtherInstance;
    r.reason = L"本地控制管道归属校验未通过（PID、监听端口或安装目录不匹配），拒绝复用。";
    return r;
  }

  r.procHandle = hProc;
  r.kind = InstanceKind::ReadyOwned;
  return r;
}

void CloseInspectHandle(InspectResult& r) {
  if (r.procHandle) {
    CloseHandle(r.procHandle);
    r.procHandle = nullptr;
  }
}

// ---------------- Process spawn & environment ----------------

std::wstring QuoteWin32Arg(const std::wstring& arg) {
  std::wstring out = L"\"";
  size_t backslashes = 0;
  for (wchar_t c : arg) {
    if (c == L'\\') {
      ++backslashes;
      continue;
    }
    if (c == L'"') {
      out.append(backslashes * 2 + 1, L'\\');
      out.push_back(L'"');
      backslashes = 0;
    } else {
      out.append(backslashes, L'\\');
      backslashes = 0;
      out.push_back(c);
    }
  }
  out.append(backslashes * 2, L'\\');
  out.push_back(L'"');
  return out;
}

bool IsExcludedEnvKey(const std::wstring& keyUpper) {
  static const wchar_t* const excluded[] = {
      L"PORT", L"ELECTRON_RUN_AS_NODE", L"NODE_OPTIONS", L"NODE_USE_ENV_PROXY",
      L"PG_CONTROL_PIPE", L"PG_INSTANCE_RECORD",
  };
  for (const wchar_t* k : excluded) {
    if (keyUpper == k) return true;
  }
  return false;
}

std::vector<wchar_t> BuildChildEnvBlock(const std::wstring& pipeName, const std::wstring& recordPath) {
  std::vector<std::wstring> entries;
  LPWCH envStrings = GetEnvironmentStringsW();
  if (envStrings) {
    const wchar_t* p = envStrings;
    while (*p) {
      std::wstring entry(p);
      p += entry.size() + 1;
      if (entry.empty()) continue;
      size_t eq = (entry[0] == L'=') ? entry.find(L'=', 1) : entry.find(L'=');
      std::wstring key = (eq == std::wstring::npos) ? entry : entry.substr(0, eq);
      std::wstring keyUpper = key;
      for (wchar_t& c : keyUpper) c = static_cast<wchar_t>(std::towupper(c));
      if (IsExcludedEnvKey(keyUpper)) continue;
      entries.push_back(entry);
    }
    FreeEnvironmentStringsW(envStrings);
  }
  entries.push_back(L"PORT=" + std::to_wstring(kDefaultPort));
  entries.push_back(L"PG_CONTROL_PIPE=" + pipeName);
  entries.push_back(L"PG_INSTANCE_RECORD=" + recordPath);

  std::sort(entries.begin(), entries.end(), [](const std::wstring& a, const std::wstring& b) {
    return _wcsicmp(a.c_str(), b.c_str()) < 0;
  });

  std::vector<wchar_t> block;
  for (const auto& e : entries) {
    block.insert(block.end(), e.begin(), e.end());
    block.push_back(L'\0');
  }
  block.push_back(L'\0');
  return block;
}

bool SpawnService(const std::wstring& rootDir, const std::wstring& pipeName, const std::wstring& recordPath,
                  HANDLE& outProc, DWORD& outPid, std::wstring& outErr) {
  std::wstring nodeExe = (std::filesystem::path(rootDir) / L"runtime" / L"node.exe").wstring();
  std::wstring serverMjs = (std::filesystem::path(rootDir) / L"desktop" / L"server.mjs").wstring();
  if (!FileExistsW(nodeExe) || !FileExistsW(serverMjs)) {
    outErr = L"缺少 runtime\\node.exe 或 desktop\\server.mjs";
    return false;
  }

  SECURITY_ATTRIBUTES sa{};
  sa.nLength = sizeof(sa);
  sa.bInheritHandle = TRUE;

  HANDLE hLog = CreateFileW(g_serviceLogPath.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                            OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
  HANDLE hNul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL, nullptr);
  if (hLog == INVALID_HANDLE_VALUE) hLog = GetStdHandle(STD_OUTPUT_HANDLE);
  if (hNul == INVALID_HANDLE_VALUE) hNul = GetStdHandle(STD_INPUT_HANDLE);

  std::wstring cmd = QuoteWin32Arg(nodeExe) + L" " + QuoteWin32Arg(serverMjs);
  std::vector<wchar_t> cmdBuf(cmd.begin(), cmd.end());
  cmdBuf.push_back(L'\0');

  std::vector<wchar_t> envBlock = BuildChildEnvBlock(pipeName, recordPath);

  STARTUPINFOW si{};
  si.cb = sizeof(si);
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = hNul;
  si.hStdOutput = hLog;
  si.hStdError = hLog;

  PROCESS_INFORMATION pi{};
  BOOL ok = CreateProcessW(nodeExe.c_str(), cmdBuf.data(), nullptr, nullptr, TRUE,
                           CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, envBlock.data(),
                           rootDir.c_str(), &si, &pi);
  DWORD err = GetLastError();

  if (hLog && hLog != GetStdHandle(STD_OUTPUT_HANDLE)) CloseHandle(hLog);
  if (hNul && hNul != GetStdHandle(STD_INPUT_HANDLE)) CloseHandle(hNul);

  if (!ok) {
    outErr = L"CreateProcessW 启动失败（错误码 " + std::to_wstring(err) + L"：" + WinErrText(err) + L"）";
    return false;
  }
  CloseHandle(pi.hThread);
  outProc = pi.hProcess;
  outPid = pi.dwProcessId;
  AppendLog(L"StartChild pid=" + std::to_wstring(outPid) + L" cwd=" + rootDir +
            L" exe=" + nodeExe + L" server=" + serverMjs);
  return true;
}

// ---------------- Browser window opening ----------------

void OpenBrowserWindow(const std::wstring& rootDir, bool noBrowser) {
  const std::wstring url = L"http://127.0.0.1:4318";
  const std::wstring profileDir = (std::filesystem::path(GetLocalAppDataDir()) / L"GeminiPaperGraderDesktop" / L"Profile").wstring();

  std::wstring pf = GetEnvVar(L"ProgramFiles", L"C:\\Program Files");
  std::wstring pfx86 = GetEnvVar(L"ProgramFiles(x86)", L"C:\\Program Files (x86)");

  std::vector<std::wstring> candidates = {
      (std::filesystem::path(pf) / L"Google\\Chrome\\Application\\chrome.exe").wstring(),
      (std::filesystem::path(pfx86) / L"Google\\Chrome\\Application\\chrome.exe").wstring(),
      (std::filesystem::path(pfx86) / L"Microsoft\\Edge\\Application\\msedge.exe").wstring(),
      (std::filesystem::path(pf) / L"Microsoft\\Edge\\Application\\msedge.exe").wstring(),
  };

  std::wstring browser;
  for (const auto& c : candidates) {
    if (FileExistsW(c)) {
      browser = c;
      break;
    }
  }

  std::wstring args;
  if (!browser.empty()) {
    args = L"--app=\"" + url + L"\" --window-size=1440,920 --user-data-dir=\"" + profileDir + L"\"";
  }
  AppendLog(L"OpenWindow: target=" + (browser.empty() ? std::wstring(L"<default-browser>") : browser) +
            L" url=" + url + L" args=" + args + L" profile=" + profileDir +
            (noBrowser ? L" [no-browser mode: log only]" : L""));

  if (noBrowser) return;

  HINSTANCE rc;
  if (!browser.empty()) {
    rc = ShellExecuteW(g_supervisorHwnd, L"open", browser.c_str(), args.c_str(), nullptr, SW_SHOWNORMAL);
  } else {
    rc = ShellExecuteW(g_supervisorHwnd, L"open", url.c_str(), nullptr, nullptr, SW_SHOWNORMAL);
  }
  if (reinterpret_cast<INT_PTR>(rc) <= 32) {
    AppendLog(L"OpenWindow failed: ShellExecute returned " + std::to_wstring(reinterpret_cast<INT_PTR>(rc)));
  }
}

// ---------------- Supervisor window & tray icon ----------------

struct SupervisorCtx {
  std::wstring rootDir;
  InstancePaths paths;
  HANDLE childProc = nullptr;
  bool weSpawned = false;
  bool noBrowser = false;
  bool autoConfirmExit = false;
  bool noDialog = false;
  bool exiting = false;
  bool trayAdded = false;
  NOTIFYICONDATAW nid{};
};

LRESULT CALLBACK SupervisorWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam);

void RemoveTrayIcon(SupervisorCtx& ctx) {
  if (ctx.trayAdded) {
    Shell_NotifyIconW(NIM_DELETE, &ctx.nid);
    ctx.trayAdded = false;
  }
}

void AddTrayIcon(HWND hwnd, SupervisorCtx& ctx) {
  ctx.nid.cbSize = sizeof(NOTIFYICONDATAW);
  ctx.nid.hWnd = hwnd;
  ctx.nid.uID = 1;
  ctx.nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
  ctx.nid.uCallbackMessage = kTrayCallbackMessage;
  ctx.nid.hIcon = LoadIconW(GetModuleHandleW(nullptr), MAKEINTRESOURCEW(1));
  if (!ctx.nid.hIcon) ctx.nid.hIcon = LoadIconW(nullptr, IDI_APPLICATION);
  wcsncpy_s(ctx.nid.szTip, L"Deep Thought · 阅卷台 (127.0.0.1:4318)", _TRUNCATE);
  if (Shell_NotifyIconW(NIM_ADD, &ctx.nid)) {
    ctx.trayAdded = true;
  }
}

void ShowTrayMenu(HWND hwnd) {
  HMENU menu = CreatePopupMenu();
  if (!menu) return;
  AppendMenuW(menu, MF_STRING, kMenuOpen, L"打开阅卷台");
  AppendMenuW(menu, MF_STRING, kMenuExit, L"退出服务");
  POINT pt{};
  GetCursorPos(&pt);
  SetForegroundWindow(hwnd);
  TrackPopupMenu(menu, TPM_RIGHTBUTTON | TPM_BOTTOMALIGN | TPM_LEFTALIGN, pt.x, pt.y, 0, hwnd, nullptr);
  PostMessageW(hwnd, WM_NULL, 0, 0);
  DestroyMenu(menu);
}

bool PortStillOccupied(int checks = 10) {
  for (int i = 0; i < checks; ++i) {
    HttpResult hr = HttpGetLoopback(kDefaultPort, "/api/health", 250);
    if (!hr.connected) return false;
    Sleep(200);
  }
  HttpResult last = HttpGetLoopback(kDefaultPort, "/api/health", 250);
  return last.connected;
}

bool HandleExitRequest(SupervisorCtx& ctx) {
  if (ctx.exiting) return false;
  if (!ctx.autoConfirmExit && !ctx.noDialog) {
    int rc = MessageBoxW(g_supervisorHwnd,
                         L"退出前请确认成绩已保存（未写盘改动会自动尝试写入）。\n确定要退出阅卷服务并关闭托盘图标吗？",
                         L"Deep Thought - 退出服务", MB_YESNO | MB_ICONQUESTION | MB_TOPMOST);
    if (rc != IDYES) {
      AppendLog(L"TrayExit cancelled by user");
      return false;
    }
  }

  ctx.exiting = true;
  AppendLog(L"TrayExit requested: closing service via local named pipe app.close()");
  InspectResult st = InspectInstance(ctx.rootDir);
  if (st.kind == InstanceKind::ReadyOwned) {
    std::string resp = SendPipeCommand(st.pipeName, "CLOSE " + WideToUtf8(st.token) + "\n", 3000);
    AppendLog(L"Control CLOSE response: " + Utf8ToWide(resp.substr(0, resp.find('\n') == std::string::npos ? resp.size() : resp.find('\n'))));
    if (st.procHandle) WaitForSingleObject(st.procHandle, 8000);
  }
  CloseInspectHandle(st);

  if (ctx.childProc) WaitForSingleObject(ctx.childProc, 1500);

  bool stopped = !PortStillOccupied(8);
  if (!stopped && ctx.weSpawned && ctx.childProc) {
    // Only terminate a child process object handle that THIS supervisor itself created via CreateProcess.
    AppendLog(L"Service did not exit via pipe; terminating only our own spawned child process handle");
    if (WaitForSingleObject(ctx.childProc, 0) == WAIT_TIMEOUT) {
      TerminateProcess(ctx.childProc, 1);
      WaitForSingleObject(ctx.childProc, 5000);
    }
    stopped = !PortStillOccupied(8);
  }

  if (!stopped) {
    ctx.exiting = false;
    std::wstring msg = L"阅卷服务未能正常退出（4318 端口仍被占用）。托盘图标保留，可再次尝试退出或检查是否有长连接程序。";
    AppendLog(L"[ERROR] " + msg);
    WriteStderrText(msg);
    if (!ctx.noDialog) {
      MessageBoxW(g_supervisorHwnd, msg.c_str(), L"Deep Thought - 退出服务", MB_OK | MB_ICONWARNING | MB_TOPMOST);
    }
    return false;
  }

  if (ctx.childProc) {
    CloseHandle(ctx.childProc);
    ctx.childProc = nullptr;
  }
  AppendLog(L"TrayExit complete: service closed via app.close(), port 4318 released");
  RemoveTrayIcon(ctx);
  PostQuitMessage(0);
  return true;
}

LRESULT CALLBACK SupervisorWndProc(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam) {
  static UINT taskbarCreatedMsg = RegisterWindowMessageW(L"TaskbarCreated");
  SupervisorCtx* ctx = reinterpret_cast<SupervisorCtx*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));

  if (msg == WM_NCCREATE) {
    CREATESTRUCTW* cs = reinterpret_cast<CREATESTRUCTW*>(lParam);
    ctx = reinterpret_cast<SupervisorCtx*>(cs->lpCreateParams);
    SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(ctx));
  }

  if (taskbarCreatedMsg && msg == taskbarCreatedMsg && ctx) {
    AddTrayIcon(hwnd, *ctx);
    return 0;
  }

  switch (msg) {
    case WM_COMMAND: {
      int id = LOWORD(wParam);
      if (id == kMenuOpen && ctx) {
        OpenBrowserWindow(ctx->rootDir, ctx->noBrowser);
        return 0;
      }
      if (id == kMenuExit && ctx) {
        HandleExitRequest(*ctx);
        return 0;
      }
      break;
    }
    case WM_APP + 101: {
      if (lParam == WM_RBUTTONUP || lParam == WM_CONTEXTMENU) {
        ShowTrayMenu(hwnd);
      } else if (lParam == WM_LBUTTONUP || lParam == WM_LBUTTONDBLCLK) {
        if (ctx) OpenBrowserWindow(ctx->rootDir, ctx->noBrowser);
      }
      return 0;
    }
    case WM_CLOSE:
      // Closing/hiding any window never stops the service; only tray "退出服务" does.
      return 0;
    case WM_DESTROY:
      if (ctx) RemoveTrayIcon(*ctx);
      return 0;
  }
  return DefWindowProcW(hwnd, msg, wParam, lParam);
}

// ---------------- Errors & diagnostics ----------------

int FailExit(bool noDialog, int exitCode, const std::wstring& reason) {
  std::wstring full = reason + L"\n\n日志位置：" + g_launcherLogPath + L"\n（服务输出日志：" + g_serviceLogPath + L"）" +
                      L"\n\n恢复办法：请确认完整解压后运行、安装目录可写；若文件缺失或损坏，请重新解压完整发布包。";
  AppendLog(L"[ERROR] exitCode=" + std::to_wstring(exitCode) + L" " + reason);
  WriteStderrText(full);
  if (!noDialog) {
    MessageBoxW(nullptr, full.c_str(), L"Deep Thought - 启动失败", MB_OK | MB_ICONERROR | MB_TOPMOST);
  }
  return exitCode;
}

// ---------------- Supervisor bootstrap & main ----------------

struct LaunchOptions {
  bool noBrowser = false;
  bool noDialog = false;
  bool autoConfirmExit = false;
  std::wstring command;
};

LaunchOptions ParseOptions(int argc, wchar_t** argv) {
  LaunchOptions o;
  o.noBrowser = EnvTruthy(L"PAPER_GRADER_NO_BROWSER");
  o.noDialog = EnvTruthy(L"PAPER_GRADER_NO_DIALOG");
  o.autoConfirmExit = EnvTruthy(L"PAPER_GRADER_AUTO_CONFIRM_EXIT");
  for (int i = 1; i < argc; ++i) {
    std::wstring a = argv[i];
    if (a == L"--no-browser") o.noBrowser = true;
    else if (a == L"--no-dialog") o.noDialog = true;
    else if (a == L"--yes") o.autoConfirmExit = true;
    else if ((a == L"--command" || a == L"--control") && i + 1 < argc) o.command = argv[++i];
  }
  return o;
}

void CloseHandleSafe(HANDLE& h) {
  if (h && h != INVALID_HANDLE_VALUE) {
    CloseHandle(h);
    h = nullptr;
  }
}

} // namespace

int WINAPI wWinMain(HINSTANCE hInst, HINSTANCE, PWSTR, int) {
  std::wstring rootDir = GetSelfDir();
  std::wstring localAppData = GetLocalAppDataDir();
  std::wstring logDir = (std::filesystem::path(localAppData) / L"GeminiPaperGraderDesktop" / L"Logs").wstring();
  std::error_code ec;
  std::filesystem::create_directories(logDir, ec);
  g_launcherLogPath = (std::filesystem::path(logDir) / L"launcher.log").wstring();
  g_serviceLogPath = (std::filesystem::path(logDir) / L"service.log").wstring();

  InstancePaths paths = ComputePaths(rootDir);
  LaunchOptions opts;

  int argc = 0;
  LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (argv) {
    opts = ParseOptions(argc, argv);
    LocalFree(argv);
  }

  AppendLog(L"Launcher start: root=" + rootDir + L" version=" + kVersionWide + L" command=" + opts.command);

  // One-shot control commands (--command open|exit|status)
  if (!opts.command.empty()) {
    HWND existing = FindWindowW(paths.windowClass.c_str(), nullptr);
    if (opts.command == L"open") {
      if (existing) {
        PostMessageW(existing, WM_COMMAND, MAKEWPARAM(kMenuOpen, 0), 0);
      } else {
        OpenBrowserWindow(rootDir, opts.noBrowser);
      }
      return 0;
    }
    if (opts.command == L"exit") {
      if (existing) {
        DWORD winPid = 0;
        GetWindowThreadProcessId(existing, &winPid);
        HANDLE hSupProc = winPid ? OpenProcess(SYNCHRONIZE, FALSE, winPid) : nullptr;
        PostMessageW(existing, WM_COMMAND, MAKEWPARAM(kMenuExit, 0), 0);
        if (hSupProc) {
          WaitForSingleObject(hSupProc, 15000);
          CloseHandle(hSupProc);
        }
        return 0;
      }
      // No supervisor window: close directly through verified local pipe.
      InspectResult st = InspectInstance(rootDir);
      bool ok = false;
      if (st.kind == InstanceKind::ReadyOwned) {
        SendPipeCommand(st.pipeName, "CLOSE " + WideToUtf8(st.token) + "\n", 3000);
        if (st.procHandle) WaitForSingleObject(st.procHandle, 8000);
        ok = !PortStillOccupied(10);
      }
      CloseInspectHandle(st);
      AppendLog(ok ? L"--command exit direct pipe close succeeded" : L"--command exit found no owned running service to close");
      return ok ? 0 : 12;
    }
    if (opts.command == L"status") {
      InspectResult st = InspectInstance(rootDir);
      std::string json = "{\"kind\":\"" +
                         std::string(st.kind == InstanceKind::ReadyOwned ? "owned" :
                                     st.kind == InstanceKind::Free ? "free" :
                                     st.kind == InstanceKind::ForeignPort ? "foreign" : "other") +
                         "\",\"pid\":" + std::to_string(st.pid) + "}";
      CloseInspectHandle(st);
      WriteStdoutText(json + "\r\n");
      return st.kind == InstanceKind::ReadyOwned ? 0 : (st.kind == InstanceKind::Free ? 2 : 3);
    }
    return FailExit(opts.noDialog, 2, L"未知 --command 参数：" + opts.command);
  }

  // Protect startup check against concurrent double-clicks via named mutexes.
  HANDLE bootMutex = CreateMutexW(nullptr, FALSE, paths.bootMutexName.c_str());
  if (!bootMutex || WaitForSingleObject(bootMutex, 30000) == WAIT_TIMEOUT) {
    CloseHandleSafe(bootMutex);
    return FailExit(opts.noDialog, 8, L"启动互斥锁等待超时，请稍后重试。");
  }

  HANDLE supMutex = CreateMutexW(nullptr, FALSE, paths.supMutexName.c_str());
  DWORD supWait = supMutex ? WaitForSingleObject(supMutex, 0) : WAIT_FAILED;
  bool acquiredSup = (supWait == WAIT_OBJECT_0 || supWait == WAIT_ABANDONED);
  if (!acquiredSup) {
    // Existing supervisor is actively holding mutex: only reopen the window.
    CloseHandleSafe(supMutex);
    ReleaseMutex(bootMutex);
    CloseHandleSafe(bootMutex);
    AppendLog(L"Supervisor mutex already owned; forwarding open-window request");
    HWND hwnd = FindWindowW(paths.windowClass.c_str(), nullptr);
    for (int i = 0; i < 40 && !hwnd; ++i) {
      Sleep(50);
      hwnd = FindWindowW(paths.windowClass.c_str(), nullptr);
    }
    if (hwnd) {
      PostMessageW(hwnd, WM_COMMAND, MAKEWPARAM(kMenuOpen, 0), 0);
    } else {
      OpenBrowserWindow(rootDir, opts.noBrowser);
    }
    return 0;
  }

  // We are the primary supervisor candidate and hold both supMutex and bootMutex.
  auto releaseBoot = [&]() {
    if (bootMutex) {
      ReleaseMutex(bootMutex);
      CloseHandleSafe(bootMutex);
    }
  };
  auto releaseSup = [&]() {
    if (supMutex) {
      ReleaseMutex(supMutex);
      CloseHandleSafe(supMutex);
    }
  };

  std::wstring nodeExe = (std::filesystem::path(rootDir) / L"runtime" / L"node.exe").wstring();
  std::wstring serverMjs = (std::filesystem::path(rootDir) / L"desktop" / L"server.mjs").wstring();
  if (!FileExistsW(nodeExe) || !FileExistsW(serverMjs)) {
    releaseBoot();
    releaseSup();
    return FailExit(opts.noDialog, 3,
                    L"便携包文件不完整：缺少内置 runtime\\node.exe 或 desktop\\server.mjs（请重新解压完整发布包）。");
  }

  SupervisorCtx ctx;
  ctx.rootDir = rootDir;
  ctx.paths = paths;
  ctx.noBrowser = opts.noBrowser;
  ctx.autoConfirmExit = opts.autoConfirmExit;
  ctx.noDialog = opts.noDialog;

  InspectResult initial = InspectInstance(rootDir);
  if (initial.kind == InstanceKind::ForeignPort || initial.kind == InstanceKind::OtherInstance) {
    std::wstring reason = initial.reason;
    InstanceKind kind = initial.kind;
    CloseInspectHandle(initial);
    releaseBoot();
    releaseSup();
    return FailExit(opts.noDialog, kind == InstanceKind::ForeignPort ? 4 : 7, reason);
  }

  bool needSpawn = initial.kind == InstanceKind::Free;
  CloseInspectHandle(initial);

  int startTimeoutMs = 20000;
  std::wstring timeoutEnv = GetEnvVar(L"PAPER_GRADER_START_TIMEOUT_MS");
  if (!timeoutEnv.empty()) {
    int v = _wtoi(timeoutEnv.c_str());
    if (v >= 500 && v <= 120000) startTimeoutMs = v;
  }

  if (needSpawn) {
    DWORD childPid = 0;
    std::wstring spawnErr;
    if (!SpawnService(rootDir, paths.pipeName, paths.recordPath, ctx.childProc, childPid, spawnErr)) {
      releaseBoot();
      releaseSup();
      return FailExit(opts.noDialog, 3, L"启动服务子进程失败：" + spawnErr);
    }
    ctx.weSpawned = true;

    ULONGLONG deadline = GetTickCount64() + static_cast<ULONGLONG>(startTimeoutMs);
    bool ready = false;
    while (GetTickCount64() < deadline) {
      if (ctx.childProc && WaitForSingleObject(ctx.childProc, 0) == WAIT_OBJECT_0) {
        DWORD exitCode = 0;
        GetExitCodeProcess(ctx.childProc, &exitCode);
        AppendLog(L"Service child exited early pid=" + std::to_wstring(childPid) +
                  L" code=" + std::to_wstring(exitCode));
        CloseHandleSafe(ctx.childProc);
        releaseBoot();
        releaseSup();
        return FailExit(opts.noDialog, 6,
                        L"阅卷服务子进程提前退出（退出码 " + std::to_wstring(exitCode) + L"，PID " +
                            std::to_wstring(childPid) + L"）。请查看服务输出日志排查端口占用、目录权限或数据读取问题。");
      }
      InspectResult st = InspectInstance(rootDir, childPid);
      InstanceKind kind = st.kind;
      bool okOwned = (kind == InstanceKind::ReadyOwned && st.pid == childPid);
      CloseInspectHandle(st);
      if (okOwned) {
        ready = true;
        break;
      }
      if (kind == InstanceKind::ForeignPort || kind == InstanceKind::OtherInstance) {
        AppendLog(L"Port 4318 taken by another service during startup; cleaning own child only");
        if (ctx.childProc) {
          if (WaitForSingleObject(ctx.childProc, 0) == WAIT_TIMEOUT) TerminateProcess(ctx.childProc, 9);
          WaitForSingleObject(ctx.childProc, 5000);
          CloseHandleSafe(ctx.childProc);
        }
        releaseBoot();
        releaseSup();
        return FailExit(opts.noDialog, 4,
                        L"启动过程中端口 4318 被其他程序或其他实例占用，已停止本实例子进程，未触碰对方进程。");
      }
      Sleep(150);
    }
    if (!ready) {
      if (ctx.childProc) {
        if (WaitForSingleObject(ctx.childProc, 0) == WAIT_TIMEOUT) TerminateProcess(ctx.childProc, 9);
        WaitForSingleObject(ctx.childProc, 5000);
        CloseHandleSafe(ctx.childProc);
      }
      releaseBoot();
      releaseSup();
      return FailExit(opts.noDialog, 5,
                      L"等待阅卷服务就绪超时（" + std::to_wstring(startTimeoutMs) +
                          L" ms 内未通过健康检查与实例归属确认）。");
    }
    AppendLog(L"ServiceReady pid=" + std::to_wstring(childPid));
  } else {
    InspectResult st = InspectInstance(rootDir);
    if (st.kind == InstanceKind::ReadyOwned) {
      ctx.childProc = st.procHandle;
      st.procHandle = nullptr;
      ctx.weSpawned = false;
      AppendLog(L"ReuseOwnedInstance pid=" + std::to_wstring(st.pid));
    }
    CloseInspectHandle(st);
  }

  const wchar_t* winClassName = paths.windowClass.c_str();
  WNDCLASSW wc{};
  wc.lpfnWndProc = SupervisorWndProc;
  wc.hInstance = hInst;
  wc.lpszClassName = winClassName;
  wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
  wc.hIcon = LoadIconW(hInst, MAKEINTRESOURCEW(1));
  wc.hbrBackground = reinterpret_cast<HBRUSH>(GetStockObject(BLACK_BRUSH));
  RegisterClassW(&wc);

  HWND hwnd = CreateWindowExW(0, winClassName, L"PaperGraderSupervisor", WS_OVERLAPPEDWINDOW, CW_USEDEFAULT,
                              CW_USEDEFAULT, 0, 0, nullptr, nullptr, hInst, &ctx);
  g_supervisorHwnd = hwnd;
  if (!hwnd) {
    AppendLog(L"[ERROR] CreateWindowExW failed for supervisor tray window");
    // Close service via verified local pipe if we just spawned it; do not leave an unsupervised orphan.
    if (ctx.weSpawned && ctx.childProc) {
      InspectResult st = InspectInstance(rootDir);
      if (st.kind == InstanceKind::ReadyOwned) {
        SendPipeCommand(st.pipeName, "CLOSE " + WideToUtf8(st.token) + "\n", 2000);
      }
      CloseInspectHandle(st);
      WaitForSingleObject(ctx.childProc, 5000);
      CloseHandleSafe(ctx.childProc);
    }
    releaseBoot();
    releaseSup();
    return FailExit(opts.noDialog, 9, L"创建托盘窗口失败，无法提供“退出服务”入口，已停止本次启动的服务。");
  }

  ShowWindow(hwnd, SW_HIDE);
  AddTrayIcon(hwnd, ctx);
  releaseBoot(); // Now secondary double-clicks can find this window and forward open requests.

  OpenBrowserWindow(rootDir, opts.noBrowser);

  MSG msg{};
  while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
    TranslateMessage(&msg);
    DispatchMessageW(&msg);
  }

  RemoveTrayIcon(ctx);
  if (ctx.childProc) CloseHandleSafe(ctx.childProc);
  releaseSup();
  AppendLog(L"Launcher exit code=" + std::to_wstring(static_cast<unsigned int>(msg.wParam)));
  return static_cast<int>(msg.wParam);
}
