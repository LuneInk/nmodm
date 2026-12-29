// GUI fixture for the opt-in Windows file-drop test. Real mouse input is
// required. Only the disposable manager window may receive this test ZIP.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Windows.Forms;

static class DropSource
{
    [DllImport("user32.dll")]
    static extern IntPtr WindowFromPoint(Point point);

    [DllImport("user32.dll")]
    static extern IntPtr GetAncestor(IntPtr window, uint flag);

    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length != 3 || (args[2] != "1" && args[2] != "2" && args[2] != "3")) return 2;
        using (var target = Process.GetProcessById(int.Parse(args[0])))
        using (var form = new Form())
        {
            var root = new FileInfo(target.MainModule.FileName).Directory.Parent;
            var file = new FileInfo(args[1]);
            if (!target.ProcessName.Equals("Nmodm", StringComparison.OrdinalIgnoreCase) ||
                target.MainWindowHandle == IntPtr.Zero ||
                !Regex.IsMatch(root.Name, @"^nmodm-native-[A-Za-z0-9_-]{6}$") ||
                !root.Parent.FullName.Equals(Path.GetTempPath().TrimEnd('\\'), StringComparison.OrdinalIgnoreCase) ||
                file.DirectoryName != root.FullName || file.Extension != ".zip" ||
                (file.Attributes & FileAttributes.ReparsePoint) != 0 || file.Length > 4096)
                return 3;

            form.StartPosition = FormStartPosition.CenterScreen;
            form.ClientSize = new Size(540, 128);
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.MaximizeBox = form.MinimizeBox = false;
            form.Text = "Nmodm - Windows drop test " + args[2];
            form.BackColor = Color.FromArgb(22, 31, 46);
            form.ForeColor = Color.White;
            var label = new Label {
                Text = "Drag the sample ZIP from left to right  -->\r\n" + file.Name,
                Font = new Font("Segoe UI", 12),
                TextAlign = ContentAlignment.MiddleCenter,
                Dock = DockStyle.Fill,
                Cursor = Cursors.Hand
            };
            form.Controls.Add(label);
            var data = new DataObject(DataFormats.FileDrop, new string[] { file.FullName });
            // If the user switched to another app, cancel before releasing the file.
            label.QueryContinueDrag += (sender, e) => {
                if (e.Action == DragAction.Drop && (target.HasExited ||
                    GetAncestor(WindowFromPoint(Cursor.Position), 2) != target.MainWindowHandle)) {
                    Console.WriteLine("Cancelled. The cursor was not over the isolated manager.");
                    e.Action = DragAction.Cancel;
                }
            };
            bool attempted = false;
            label.MouseDown += (sender, e) => {
                if (e.Button != MouseButtons.Left) return;
                form.Hide();
                attempted = true;
                var result = label.DoDragDrop(data, DragDropEffects.Copy);
                Console.WriteLine("Windows drop result: " + result);
                form.Close();
            };
            Application.Run(form);
            return attempted ? 0 : 4;
        }
    }
}
