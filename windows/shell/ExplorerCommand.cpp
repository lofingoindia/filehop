#include <windows.h>
#include <appmodel.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <wrl/client.h>
#include <memory>
#include <new>
#include <string>

using Microsoft::WRL::ComPtr;

namespace {
constexpr GUID commandId = { 0x14f620df, 0x565f, 0x4e1d, { 0xae, 0x51, 0x12, 0xff, 0x34, 0x83, 0x3a, 0xb6 } };
constexpr DWORD maxItems = 200;
constexpr size_t maxCharacters = 1024 * 1024;
HMODULE module;
volatile LONG references;

HRESULT externalDirectory(std::wstring& output) {
    using GetPath = LONG(WINAPI*)(PackagePathType, UINT32*, PWSTR);
    const auto getPath = reinterpret_cast<GetPath>(GetProcAddress(GetModuleHandleW(L"kernelbase.dll"), "GetCurrentPackagePath2"));
    if (!getPath) return HRESULT_FROM_WIN32(ERROR_NOT_SUPPORTED);
    UINT32 length = 0;
    auto status = getPath(PackagePathType_EffectiveExternal, &length, nullptr);
    if (status != ERROR_INSUFFICIENT_BUFFER) return HRESULT_FROM_WIN32(status);
    output.resize(length);
    status = getPath(PackagePathType_EffectiveExternal, &length, output.data());
    if (status != ERROR_SUCCESS) return HRESULT_FROM_WIN32(status);
    output.resize(length - 1);
    return S_OK;
}

HRESULT launch(const std::wstring& paths) {
    std::wstring appDir;
    auto hr = externalDirectory(appDir);
    if (FAILED(hr)) return hr;
    const auto executable = appDir + L"\\FileHop.exe";
    const auto attributes = GetFileAttributesW(executable.c_str());
    if (attributes == INVALID_FILE_ATTRIBUTES || (attributes & FILE_ATTRIBUTE_DIRECTORY)) {
        return HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND);
    }

    PWSTR localAppData = nullptr;
    hr = SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DONT_VERIFY, nullptr, &localAppData);
    if (FAILED(hr)) return hr;
    std::wstring directory(localAppData);
    CoTaskMemFree(localAppData);
    directory += L"\\FileHopShell";
    if (!CreateDirectoryW(directory.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS) {
        return HRESULT_FROM_WIN32(GetLastError());
    }
    const auto directoryFlags = GetFileAttributesW(directory.c_str());
    if (directoryFlags == INVALID_FILE_ATTRIBUTES || !(directoryFlags & FILE_ATTRIBUTE_DIRECTORY) ||
        (directoryFlags & FILE_ATTRIBUTE_REPARSE_POINT)) return HRESULT_FROM_WIN32(ERROR_DIRECTORY);

    GUID requestId;
    hr = CoCreateGuid(&requestId);
    if (FAILED(hr)) return hr;
    wchar_t guid[39];
    if (StringFromGUID2(requestId, guid, ARRAYSIZE(guid)) != ARRAYSIZE(guid)) return E_UNEXPECTED;
    const std::wstring id(guid + 1, 36);
    const auto requestPath = directory + L"\\" + id + L".request";
    // The argument carries only a random request ID. The paths are UTF-16 and never parsed as switches.
    auto args = L"\"" + executable + L"\" --filehop-shell=" + id;
    HANDLE file = CreateFileW(requestPath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW,
        FILE_ATTRIBUTE_TEMPORARY | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (file == INVALID_HANDLE_VALUE) return HRESULT_FROM_WIN32(GetLastError());
    const auto bytes = static_cast<DWORD>(paths.size() * sizeof(wchar_t));
    DWORD written = 0;
    const bool saved = WriteFile(file, paths.data(), bytes, &written, nullptr) && written == bytes;
    CloseHandle(file);
    if (!saved) {
        DeleteFileW(requestPath.c_str());
        return HRESULT_FROM_WIN32(ERROR_WRITE_FAULT);
    }

    STARTUPINFOW startup = { sizeof(startup) };
    PROCESS_INFORMATION child{};
    if (!CreateProcessW(executable.c_str(), args.data(), nullptr, nullptr, FALSE, 0,
        nullptr, appDir.c_str(), &startup, &child)) {
        const auto error = GetLastError();
        DeleteFileW(requestPath.c_str());
        return HRESULT_FROM_WIN32(error);
    }
    CloseHandle(child.hThread);
    CloseHandle(child.hProcess);
    return S_OK;
}

class Command final : public IExplorerCommand {
public:
    Command() { InterlockedIncrement(&references); }
    ~Command() { InterlockedDecrement(&references); }

    IFACEMETHODIMP QueryInterface(REFIID iid, void** out) override {
        *out = nullptr;
        if (iid != IID_IUnknown && iid != __uuidof(IExplorerCommand)) return E_NOINTERFACE;
        *out = static_cast<IExplorerCommand*>(this);
        AddRef();
        return S_OK;
    }
    IFACEMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&count); }
    IFACEMETHODIMP_(ULONG) Release() override {
        const LONG left = InterlockedDecrement(&count);
        if (!left) delete this;
        return left;
    }
    IFACEMETHODIMP GetTitle(IShellItemArray*, PWSTR* out) override {
        return SHStrDupW(L"Share with FileHop", out);
    }
    IFACEMETHODIMP GetIcon(IShellItemArray*, PWSTR* out) override {
        try {
            std::wstring file(32768, L'\0');
            const auto length = GetModuleFileNameW(module, file.data(), static_cast<DWORD>(file.size()));
            if (!length || length >= file.size()) return E_FAIL;
            file.resize(length);
            file += L",-101";
            return SHStrDupW(file.c_str(), out);
        } catch (const std::bad_alloc&) { return E_OUTOFMEMORY; }
    }
    IFACEMETHODIMP GetToolTip(IShellItemArray*, PWSTR* out) override {
        return SHStrDupW(L"Add the selected files to FileHop", out);
    }
    IFACEMETHODIMP GetCanonicalName(GUID* out) override { *out = commandId; return S_OK; }
    IFACEMETHODIMP GetState(IShellItemArray* items, BOOL, EXPCMDSTATE* out) override {
        *out = ECS_ENABLED;
        DWORD itemsSelected = 0;
        if (items && SUCCEEDED(items->GetCount(&itemsSelected))) {
            *out = itemsSelected == 0 ? ECS_HIDDEN : itemsSelected <= maxItems ? ECS_ENABLED : ECS_DISABLED;
        }
        return S_OK;
    }
    IFACEMETHODIMP GetFlags(EXPCMDFLAGS* out) override { *out = ECF_DEFAULT; return S_OK; }
    IFACEMETHODIMP EnumSubCommands(IEnumExplorerCommand** out) override { *out = nullptr; return E_NOTIMPL; }

    IFACEMETHODIMP Invoke(IShellItemArray* items, IBindCtx*) override {
        if (!items) return E_INVALIDARG;
        DWORD itemCount = 0;
        if (FAILED(items->GetCount(&itemCount)) || !itemCount || itemCount > maxItems) return E_INVALIDARG;
        try {
            std::wstring paths;
            for (DWORD i = 0; i < itemCount; i++) {
                ComPtr<IShellItem> item;
                if (FAILED(items->GetItemAt(i, &item))) continue;
                SFGAOF type = 0;
                if (FAILED(item->GetAttributes(SFGAO_FILESYSTEM | SFGAO_FOLDER, &type)) ||
                    !(type & SFGAO_FILESYSTEM) || (type & SFGAO_FOLDER)) continue;
                PWSTR value = nullptr;
                if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &value)) && value) {
                    const std::unique_ptr<wchar_t, decltype(&CoTaskMemFree)> owned(value, CoTaskMemFree);
                    const auto length = wcslen(owned.get());
                    if (length == 0 || length >= 32768 || paths.size() + length + 1 > maxCharacters) return E_INVALIDARG;
                    paths.append(owned.get(), length);
                    paths.push_back(L'\0');
                }
            }
            return paths.empty() ? E_INVALIDARG : launch(paths);
        } catch (const std::bad_alloc&) { return E_OUTOFMEMORY; }
        catch (...) { return E_FAIL; }
    }
private:
    volatile LONG count = 1;
};

class Factory final : public IClassFactory {
public:
    Factory() { InterlockedIncrement(&references); }
    ~Factory() { InterlockedDecrement(&references); }
    IFACEMETHODIMP QueryInterface(REFIID iid, void** out) override {
        *out = nullptr;
        if (iid != IID_IUnknown && iid != IID_IClassFactory) return E_NOINTERFACE;
        *out = static_cast<IClassFactory*>(this);
        AddRef();
        return S_OK;
    }
    IFACEMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&count); }
    IFACEMETHODIMP_(ULONG) Release() override {
        const LONG left = InterlockedDecrement(&count);
        if (!left) delete this;
        return left;
    }
    IFACEMETHODIMP CreateInstance(IUnknown* outer, REFIID iid, void** out) override {
        *out = nullptr;
        if (outer) return CLASS_E_NOAGGREGATION;
        const auto command = new (std::nothrow) Command();
        if (!command) return E_OUTOFMEMORY;
        const auto hr = command->QueryInterface(iid, out);
        command->Release();
        return hr;
    }
    IFACEMETHODIMP LockServer(BOOL lock) override {
        if (lock) InterlockedIncrement(&references);
        else InterlockedDecrement(&references);
        return S_OK;
    }
private:
    volatile LONG count = 1;
};
}

BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) module = instance;
    return TRUE;
}

STDAPI DllGetClassObject(REFCLSID clsid, REFIID iid, void** out) {
    *out = nullptr;
    if (clsid != commandId) return CLASS_E_CLASSNOTAVAILABLE;
    const auto factory = new (std::nothrow) Factory();
    if (!factory) return E_OUTOFMEMORY;
    const auto result = factory->QueryInterface(iid, out);
    factory->Release();
    return result;
}

STDAPI DllCanUnloadNow() {
    return InterlockedCompareExchange(&references, 0, 0) == 0 ? S_OK : S_FALSE;
}
