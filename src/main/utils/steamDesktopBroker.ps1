# Existing desktop broker; see https://devblogs.microsoft.com/oldnewthing/20131118-00/?p=2643
# Fixed stdin protocol: prepare -> ready; launch -> submitted; anything else aborts.
# Do not substitute user data into this script or fall back to elevated process creation.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32;

public sealed class SteamDesktopBroker : IDisposable
{
    private IntPtr processHandle;
    private IntPtr tokenHandle;
    private uint desktopPid;
    private string ownerSid;
    private object shellDispatch;
    // Retain all proxies across the ready/launch handshake.
    private object shellWindows, desktopWindow, browser, view, background;
    public string Executable { get; private set; }
    public string OwnerSid { get { return ownerSid; } }
    public uint DesktopPid { get { return desktopPid; } }

    public void Prepare()
    {
        if (processHandle != IntPtr.Zero) throw new InvalidOperationException("Already prepared");
        IntPtr shellHwnd = GetShellWindow();
        if (shellHwnd == IntPtr.Zero) throw new InvalidOperationException("No desktop shell");
        GetWindowThreadProcessId(shellHwnd, out desktopPid);
        processHandle = OpenProcess(0x1000, false, desktopPid); // QUERY_LIMITED_INFORMATION
        Check(processHandle != IntPtr.Zero, "Cannot inspect desktop process");
        Check(OpenProcessToken(processHandle, 0x0008, out tokenHandle), "Cannot inspect desktop token");
        ownerSid = ReadOwnerSid();
        VerifyDesktop();

        Guid clsid = new Guid("9BA05972-F6A8-11CF-A442-00A0C90A8F39");
        Guid iid = typeof(IShellWindowsLookup).GUID;
        // Existing shell automation server; never activate an in-process Shell.Application.
        IShellWindowsLookup windows;
        Marshal.ThrowExceptionForHR(CoCreateInstance(ref clsid, IntPtr.Zero, 4, ref iid, out windows));
        shellWindows = windows;
        object desktopLocation = 0, root = null;
        int hwnd;
        desktopWindow = windows.FindWindowSW(ref desktopLocation, ref root, 8, out hwnd, 1);
        Check(desktopWindow != null && hwnd != 0, "Desktop automation is unavailable");
        uint automationPid;
        GetWindowThreadProcessId(new IntPtr(unchecked((long)(uint)hwnd)), out automationPid);
        Check(automationPid == desktopPid, "Desktop automation belongs to another process");

        Guid service = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837");
        Guid shellBrowserId = typeof(IShellBrowserView).GUID;
        browser = ((IComServiceProvider)desktopWindow).QueryService(ref service, ref shellBrowserId);
        view = ((IShellBrowserView)browser).QueryActiveShellView();
        Guid dispatchId = new Guid("00020400-0000-0000-C000-000000000046");
        background = ((IShellViewBackground)view).GetItemObject(0, ref dispatchId);
        shellDispatch = background.GetType().InvokeMember("Application", BindingFlags.GetProperty,
            null, background, null);
        Check(shellDispatch != null, "Desktop application dispatch is unavailable");

        // Read the interactive user's hive, including over-the-shoulder UAC elevation.
        using (RegistryKey steam = Registry.Users.OpenSubKey(ownerSid + @"\Software\Valve\Steam"))
        {
            string location = steam == null ? null : steam.GetValue("SteamPath", null,
                RegistryValueOptions.DoNotExpandEnvironmentNames) as string;
            Executable = ResolveCandidate(location);
        }
        if (Executable == null)
            Executable = ResolveCandidate(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Steam"));
        if (Executable == null)
            Executable = ResolveCandidate(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Steam"));
        Check(Executable != null, "Steam executable not found for desktop user");
        VerifyDesktop();
    }

    public void Launch()
    {
        Check(shellDispatch != null && Executable != null, "Not prepared");
        VerifyDesktop();
        Check(File.Exists(Executable), "Steam executable no longer exists");
        // All target data are COM arguments. No protocol, command shell, runas, or direct spawn.
        shellDispatch.GetType().InvokeMember("ShellExecute", BindingFlags.InvokeMethod,
            null, shellDispatch, new object[] { Executable, "-silent", Path.GetDirectoryName(Executable), "open", 1 });
    }

    private static string ResolveCandidate(string location)
    {
        if (String.IsNullOrWhiteSpace(location)) return null;
        location = location.Trim();
        if (location.Length >= 2 && location[0] == '"' && location[location.Length - 1] == '"')
            location = location.Substring(1, location.Length - 2);
        // Keep the supported Steam surface to local, fully qualified drive paths.
        if (location.Length < 3 || !Char.IsLetter(location[0]) || location[1] != ':' ||
            (location[2] != '\\' && location[2] != '/')) return null;
        try
        {
            string candidate = String.Equals(Path.GetFileName(location), "steam.exe", StringComparison.OrdinalIgnoreCase)
                ? location : Path.Combine(location, "steam.exe");
            candidate = Path.GetFullPath(candidate);
            return File.Exists(candidate) ? candidate : null;
        }
        catch (ArgumentException) { return null; }
        catch (NotSupportedException) { return null; }
        catch (PathTooLongException) { return null; }
    }

    private void VerifyDesktop()
    {
        uint currentPid, exitCode;
        IntPtr hwnd = GetShellWindow();
        Check(hwnd != IntPtr.Zero, "Desktop disappeared");
        GetWindowThreadProcessId(hwnd, out currentPid);
        Check(currentPid == desktopPid, "Desktop changed during operation");
        Check(GetExitCodeProcess(processHandle, out exitCode) && exitCode == 259, "Desktop process exited");
        uint session;
        Check(ProcessIdToSessionId(desktopPid, out session) && session == (uint)Process.GetCurrentProcess().SessionId,
            "Desktop session mismatch");
        var image = new System.Text.StringBuilder(32768);
        uint imageLength = (uint)image.Capacity;
        Check(QueryFullProcessImageName(processHandle, 0, image, ref imageLength), "Cannot identify desktop image");
        var windows = new System.Text.StringBuilder(32768);
        Check(GetWindowsDirectory(windows, (uint)windows.Capacity) > 0, "Cannot locate Windows");
        Check(String.Equals(Path.GetFullPath(image.ToString()), Path.Combine(windows.ToString(), "explorer.exe"),
            StringComparison.OrdinalIgnoreCase), "Desktop is not Windows Explorer");

        IntPtr elevation = ReadToken(20); // TokenElevation
        try { Check(Marshal.ReadInt32(elevation) == 0, "Desktop is elevated"); }
        finally { Marshal.FreeHGlobal(elevation); }
        IntPtr integrity = ReadToken(25); // TokenIntegrityLevel: TOKEN_MANDATORY_LABEL
        try
        {
            IntPtr sid = Marshal.ReadIntPtr(integrity);
            Check(IsValidSid(sid), "Invalid desktop integrity SID");
            byte count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
            Check(count > 0, "Missing desktop integrity level");
            uint rid = unchecked((uint)Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1))));
            Check(rid >= 0x2000 && rid < 0x3000, "Desktop is not medium integrity");
        }
        finally { Marshal.FreeHGlobal(integrity); }
        Check(String.Equals(ReadOwnerSid(), ownerSid, StringComparison.Ordinal), "Desktop user changed");
    }

    private string ReadOwnerSid()
    {
        IntPtr info = ReadToken(1); // TokenUser
        try { return new SecurityIdentifier(Marshal.ReadIntPtr(info)).Value; }
        finally { Marshal.FreeHGlobal(info); }
    }
    private IntPtr ReadToken(int informationClass)
    {
        int length;
        GetTokenInformation(tokenHandle, informationClass, IntPtr.Zero, 0, out length);
        Check(length > 0 && length < 65536, "Cannot size desktop token information");
        IntPtr buffer = Marshal.AllocHGlobal(length);
        if (!GetTokenInformation(tokenHandle, informationClass, buffer, length, out length))
        { Marshal.FreeHGlobal(buffer); throw new InvalidOperationException("Cannot read desktop token information"); }
        return buffer;
    }
    private static void Check(bool condition, string message)
    { if (!condition) throw new InvalidOperationException(message); }
    public void Dispose()
    {
        if (tokenHandle != IntPtr.Zero) { CloseHandle(tokenHandle); tokenHandle = IntPtr.Zero; }
        if (processHandle != IntPtr.Zero) { CloseHandle(processHandle); processHandle = IntPtr.Zero; }
        // RCWs die with this one-shot helper process; do not release shared RCWs prematurely.
    }

    [DllImport("user32.dll")] private static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("kernel32.dll", SetLastError=true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] private static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, System.Text.StringBuilder path, ref uint size);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern uint GetWindowsDirectory(System.Text.StringBuilder path, uint size);
    [DllImport("advapi32.dll")] private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] private static extern bool GetTokenInformation(IntPtr token, int kind, IntPtr info, int length, out int returned);
    [DllImport("advapi32.dll")] private static extern bool IsValidSid(IntPtr sid);
    [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
    [DllImport("ole32.dll", PreserveSig=true)] private static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint context, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out IShellWindowsLookup result);

    [ComImport, Guid("85CB6900-4D95-11CF-960C-0080C7F4EE85"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
    private interface IShellWindowsLookup
    {
        [return: MarshalAs(UnmanagedType.IDispatch)]
        object FindWindowSW([MarshalAs(UnmanagedType.Struct)] ref object location,
            [MarshalAs(UnmanagedType.Struct)] ref object root, int windowClass, out int hwnd, int options);
    }
    [ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IComServiceProvider
    {
        [return: MarshalAs(UnmanagedType.Interface)] object QueryService(ref Guid service, ref Guid iid);
    }
    // Uncalled slots preserve the Windows SDK vtable order, including IOleWindow.
    [ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellBrowserView
    {
        void Slot01(); void Slot02(); void Slot03(); void Slot04(); void Slot05(); void Slot06();
        void Slot07(); void Slot08(); void Slot09(); void Slot10(); void Slot11(); void Slot12();
        [return: MarshalAs(UnmanagedType.Interface)] IShellViewBackground QueryActiveShellView();
    }
    [ComImport, Guid("000214E3-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellViewBackground
    {
        void Slot01(); void Slot02(); void Slot03(); void Slot04(); void Slot05(); void Slot06();
        void Slot07(); void Slot08(); void Slot09(); void Slot10(); void Slot11(); void Slot12();
        [return: MarshalAs(UnmanagedType.Interface)] object GetItemObject(uint aspect, ref Guid iid);
    }
}
'@

$broker = $null
try {
    if ([Console]::ReadLine() -cne 'prepare') { throw 'Expected prepare request' }
    $broker = New-Object SteamDesktopBroker
    $broker.Prepare()
    [Console]::WriteLine((@{ status = 'ready'; pid = $broker.DesktopPid; sid = $broker.OwnerSid; executable = $broker.Executable } | ConvertTo-Json -Compress))
    # Parent must enforce a bounded timeout, and close stdin on cancellation/termination failure.
    if ([Console]::ReadLine() -cne 'launch') { throw 'Launch cancelled or invalid request' }
    $broker.Launch()
    [Console]::WriteLine('{"status":"submitted"}')
    exit 0
} catch {
    [Console]::WriteLine((@{ status = 'error'; message = $_.Exception.Message } | ConvertTo-Json -Compress))
    exit 1
} finally {
    if ($null -ne $broker) { $broker.Dispose() }
}
