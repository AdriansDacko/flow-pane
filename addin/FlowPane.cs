// Flow Pane: a SOLIDWORKS task pane that shows live air flow around the open part or assembly.
// This file only reads the model. It never edits, saves or closes your documents.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;
using SolidWorks.Interop.sldworks;
using SolidWorks.Interop.swconst;
using SolidWorks.Interop.swpublished;

[assembly: AssemblyTitle("Flow Pane")]
[assembly: AssemblyVersion("1.1.1.0")]
[assembly: ComVisible(false)]

namespace FlowPane
{
    [ComVisible(true), Guid("6E1B7A52-3C0D-4F3E-9A41-7D2C58F0B9E6"), ProgId("FlowPane.Addin"), ClassInterface(ClassInterfaceType.None)]
    public class Addin : ISwAddin
    {
        Controller controller;

        static Addin()
        {
            // SOLIDWORKS carries its own copy of the browser control. Make sure ours is found when versions differ.
            AppDomain.CurrentDomain.AssemblyResolve += delegate(object sender, ResolveEventArgs e)
            {
                string name = new AssemblyName(e.Name).Name;
                if (!name.StartsWith("Microsoft.Web.WebView2", StringComparison.Ordinal) && !name.StartsWith("SolidWorks.Interop", StringComparison.OrdinalIgnoreCase)) return null;
                string file = Path.Combine(Folder, name + ".dll");
                return File.Exists(file) ? Assembly.LoadFrom(file) : null;
            };
        }

        internal static string Folder { get { return Path.GetDirectoryName(new Uri(typeof(Addin).Assembly.CodeBase).LocalPath); } }

        public bool ConnectToSW(object ThisSW, int Cookie)
        {
            try { controller = Start((SldWorks)ThisSW); return true; }
            catch (Exception e) { Log.Write(e); return false; }
        }
        static Controller Start(SldWorks sw) { return new Controller(sw); }

        public bool DisconnectFromSW()
        {
            try { if (controller != null) controller.Dispose(); } catch (Exception e) { Log.Write(e); }
            controller = null; GC.Collect(); GC.WaitForPendingFinalizers(); return true;
        }

        [ComRegisterFunction]
        public static void Register(Type t)
        {
            string id = t.GUID.ToString("B").ToUpperInvariant();
            using (RegistryKey k = Registry.LocalMachine.CreateSubKey("SOFTWARE\\SolidWorks\\Addins\\" + id))
            { k.SetValue(null, 1); k.SetValue("Title", "Flow Pane"); k.SetValue("Description", "Live air flow around the open part"); }
            using (RegistryKey k = Registry.CurrentUser.CreateSubKey("Software\\SolidWorks\\AddInsStartup\\" + id)) k.SetValue(null, 1, RegistryValueKind.DWord);
        }

        [ComUnregisterFunction]
        public static void Unregister(Type t)
        {
            string id = t.GUID.ToString("B").ToUpperInvariant();
            Registry.LocalMachine.DeleteSubKey("SOFTWARE\\SolidWorks\\Addins\\" + id, false);
            Registry.CurrentUser.DeleteSubKey("Software\\SolidWorks\\AddInsStartup\\" + id, false);
        }
    }

    static class Log
    {
        public static readonly string Data = Path.Combine(System.Environment.GetFolderPath(System.Environment.SpecialFolder.LocalApplicationData), "FlowPane");
        public static void Write(object o)
        {
            try { Directory.CreateDirectory(Data); File.AppendAllText(Path.Combine(Data, "log.txt"), DateTime.Now.ToString("s") + "  " + o + System.Environment.NewLine); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    // Watches which document is open and when it changes.
    sealed class Controller : IDisposable
    {
        readonly SldWorks sw;
        readonly TaskpaneView view;
        readonly Pane pane;
        // The timers only ask for work. SOLIDWORKS is read when it reports that it is idle: while a file is still
        // opening, its timers run too, and asking for the view then can leave the part without a window.
        readonly Timer timer = new Timer(), turn = new Timer();
        bool look, follow;
        double[] angle = new double[9]; // the view angle last sent to the pane
        ModelDoc2 watched; string shownKey, upKey, up = "+Y"; uint shownHash; bool pending = true, force, shownOnce, awake = true;
        DateTime changed = DateTime.MinValue;

        public Controller(SldWorks app)
        {
            sw = app;
            string[] icons = new string[6]; int[] size = { 20, 32, 40, 64, 96, 128 };
            for (int i = 0; i < 6; i++) icons[i] = Path.Combine(Addin.Folder, "icons", "flow" + size[i] + ".png");
            view = sw.CreateTaskpaneView3(icons, "Flow Pane");
            pane = new Pane(delegate { force = true; Touch(); }, OnPane, new IntPtr(((Frame)sw.Frame()).GetHWndx64()));
            view.DisplayWindowFromHandlex64(pane.Handle.ToInt64());
            pane.Begin();
            sw.ActiveModelDocChangeNotify += OnDocument;
            sw.FileCloseNotify += OnClose;
            sw.OnIdleNotify += OnIdle;
            timer.Interval = 250; timer.Tick += delegate { look = true; pane.Send("{\"type\":\"beat\"}"); }; timer.Start(); // without this beat the flow gives way to SOLIDWORKS
            turn.Interval = 50; turn.Tick += delegate { follow = true; };
        }

        void OnPane(string message)
        {
            if (message == "ready") SendSettings();
            else if (message == "follow 1") { angle = new double[9]; turn.Start(); }
            else if (message == "follow 0") turn.Stop();
        }

        // The pane turns and zooms with the same settings as SOLIDWORKS.
        void SendSettings()
        {
            try
            {
                double step = sw.GetUserPreferenceDoubleValue((int)swUserPreferenceDoubleValue_e.swViewRotationArrowKeys); if (step > 0 && step < 1.6) step *= 180 / Math.PI;
                bool reverse = sw.GetUserPreferenceToggle((int)swUserPreferenceToggle_e.swViewReverseWheelZoomDirection);
                Log.Write("arrow keys turn " + step.ToString("0.#", CultureInfo.InvariantCulture) + " degrees, wheel reversed " + reverse);
                pane.Send("{\"type\":\"prefs\",\"reverse\":" + (reverse ? "true" : "false") + ",\"arrow\":" + step.ToString("0.###", CultureInfo.InvariantCulture) + "}");
            }
            catch (COMException e) { Log.Write(e); }
        }

        // While the pane follows the SOLIDWORKS view, send its angle whenever it changes.
        void Turn()
        {
            if (!awake || pending) return;
            try
            {
                double[] m = Angle(watched); if (m == null) return;
                bool moved = false; for (int i = 0; i < 9; i++) if (Math.Abs(m[i] - angle[i]) > 1e-4) moved = true;
                if (!moved) return;
                angle = m; StringBuilder b = new StringBuilder("{\"type\":\"view\",\"m\":[");
                for (int i = 0; i < 9; i++) b.Append(i > 0 ? "," : "").Append(m[i].ToString("0.######", CultureInfo.InvariantCulture));
                pane.Send(b.Append("]}").ToString());
            }
            catch (COMException) { } catch (InvalidComObjectException) { } // the document is closing
        }
        // Screen directions of the model's X, Y and Z axes, three numbers each.
        static double[] Angle(ModelDoc2 doc)
        {
            ModelView v = doc == null ? null : doc.ActiveView as ModelView; MathTransform t = v == null ? null : v.Orientation3;
            double[] m = t == null ? null : t.ArrayData as double[]; if (m == null || m.Length < 9) return null;
            double[] r = new double[9]; Array.Copy(m, r, 9); return r;
        }

        void Touch() { pending = true; changed = DateTime.Now; }
        int OnIdle()
        {
            if (follow) { follow = false; Turn(); }
            if (look) { look = false; Look(); }
            return 0;
        }
        int OnDocument() { Touch(); return 0; }
        int OnClose(string file, int reason) { Touch(); return 0; }
        int OnRebuild(object feature) { Touch(); return 0; }

        void Watch(ModelDoc2 doc)
        {
            if (ReferenceEquals(doc, watched)) return;
            Unwatch(); watched = doc;
            PartDoc part = doc as PartDoc; AssemblyDoc asm = doc as AssemblyDoc;
            if (part != null) part.RegenPostNotify2 += OnRebuild;
            else if (asm != null) asm.RegenPostNotify2 += OnRebuild;
        }
        void Unwatch()
        {
            try
            {
                PartDoc part = watched as PartDoc; AssemblyDoc asm = watched as AssemblyDoc;
                if (part != null) part.RegenPostNotify2 -= OnRebuild;
                else if (asm != null) asm.RegenPostNotify2 -= OnRebuild;
            }
            catch (COMException) { } catch (InvalidComObjectException) { } // the document is already closed
            watched = null;
        }

        void Look()
        {
            timer.Stop();
            try
            {
                bool visible = pane.OnScreen;
                if (visible != awake) { awake = visible; pane.Send("{\"type\":\"sleep\",\"on\":" + (visible ? "false" : "true") + "}"); }
                if (!pending && shownKey != null && sw.ActiveDoc == null) Touch(); // the last document closed after its notice, for example past a save question
                if (!pending || !pane.Ready || (DateTime.Now - changed).TotalMilliseconds < 350) return;
                ModelDoc2 doc = sw.ActiveDoc as ModelDoc2;
                if (doc != null && !shownOnce) { shownOnce = true; view.ShowView(); return; }
                if (!visible) return; // wait until somebody is looking
                pending = false; Show(doc);
            }
            catch (Exception x) { Log.Write(x); pane.Send("{\"type\":\"error\",\"text\":\"Could not read this model. Details are in log.txt.\"}"); }
            finally { timer.Start(); }
        }

        void Show(ModelDoc2 doc)
        {
            int type = doc == null ? -1 : doc.GetType();
            if (type != (int)swDocumentTypes_e.swDocPART && type != (int)swDocumentTypes_e.swDocASSEMBLY)
            { Unwatch(); shownKey = null; pane.Send("{\"type\":\"none\"}"); return; }
            Watch(doc);
            string title = doc.GetTitle(), path = doc.GetPathName(), key = string.IsNullOrEmpty(path) ? title : path;
            if (key != shownKey) pane.Send("{\"type\":\"busy\",\"name\":" + Json(title) + "}");
            MeshReader m = new MeshReader();
            if (type == (int)swDocumentTypes_e.swDocPART) m.Part((PartDoc)doc); else m.Assembly((AssemblyDoc)doc);
            if (m.Triangles == 0) { shownKey = null; pane.Send("{\"type\":\"none\"}"); return; }
            if (key != upKey) { upKey = key; up = UpAxis(doc); } // decided once per document, so turning the view later changes nothing
            uint hash = m.Hash(); bool same = key == shownKey;
            if (same && hash == shownHash && !force) return; // a rebuild that did not change the shape
            force = false; shownKey = key; shownHash = hash;
            Log.Write(m.Triangles + " triangles, " + m.Sheets + " of them open surfaces" + (m.Skipped > 0 ? ", " + m.Skipped + " components not read" : ""));
            string file = m.Save(pane.MeshFolder);
            pane.Send("{\"type\":\"mesh\",\"url\":\"mesh/" + file + "\",\"name\":" + Json(title) + ",\"up\":\"" + up + "\",\"keep\":" + (same ? "true" : "false") +
                (m.Skipped > 0 ? ",\"warn\":" + Json(m.Skipped + (m.Skipped == 1 ? " component could not be read" : " components could not be read") + ". Set lightweight or large-assembly components to resolved, then press Reload.") : "") + "}");
        }

        // Which model axis points up. Some templates stand along Z, others along Y.
        static string UpAxis(ModelDoc2 doc)
        {
            string best = null;
            try
            {
                best = Upright(Angle(doc), 0.7);
                if (best == null) best = Upright(doc.GetStandardViewRotation((int)swStandardViews_e.swFrontView) as double[], 0.7);
            }
            catch (COMException e) { Log.Write(e); }
            Log.Write("up axis " + (best ?? "not clear, using +Y")); return best ?? "+Y";
        }
        // The axis that points up the screen, if one clearly does. m holds the screen directions of X, Y and Z, three numbers each.
        internal static string Upright(double[] m, double limit)
        {
            if (m == null || m.Length < 9) return null;
            for (int i = 0; i < 3; i++) if (m[i * 3 + 1] >= limit) return "+" + "XYZ"[i];
            return null;
        }

        internal static string Json(string s)
        {
            StringBuilder b = new StringBuilder("\"");
            foreach (char c in s ?? "") { if (c == '"' || c == '\\') b.Append('\\').Append(c); else if (c < 32) b.Append(' '); else b.Append(c); }
            return b.Append('"').ToString();
        }

        public void Dispose()
        {
            turn.Stop(); turn.Dispose(); timer.Stop(); timer.Dispose(); Unwatch();
            sw.ActiveModelDocChangeNotify -= OnDocument; sw.FileCloseNotify -= OnClose; sw.OnIdleNotify -= OnIdle;
            pane.Close(); view.DeleteView(); Marshal.ReleaseComObject(view);
        }
    }

    // Collects the triangles SOLIDWORKS already uses to draw the model.
    sealed class MeshReader
    {
        // Solids first, then surfaces. The pane fills solids, and treats open surfaces as thin walls with air on both sides.
        readonly List<float[]> pos = new List<float[]>(), nrm = new List<float[]>(), sheetPos = new List<float[]>(), sheetNrm = new List<float[]>();
        public int Triangles, Sheets, Skipped;

        public void Part(PartDoc part)
        {
            Bodies(part.GetBodies2((int)swBodyType_e.swSolidBody, true), null, false, false);
            Bodies(part.GetBodies2((int)swBodyType_e.swSheetBody, true), null, true, false);
        }

        public void Assembly(AssemblyDoc asm)
        {
            object[] list = asm.GetComponents(false) as object[]; if (list == null) return;
            double smallest = list.Length > 300 ? 0.004 * Diagonal(asm.GetBox(0) as double[]) : 0; // screws do not change the flow
            foreach (object o in list)
            {
                Component2 c = (Component2)o;
                if (c.IsSuppressed() || c.IsHidden(true) || c.IsEnvelope()) continue;
                if (c.GetPathName().EndsWith(".sldasm", StringComparison.OrdinalIgnoreCase)) continue; // its parts are listed too
                if (smallest > 0 && Diagonal(c.GetBox(false, false) as double[]) < smallest) continue;
                MathTransform mt = c.Transform2; double[] t = mt == null ? null : mt.ArrayData as double[];
                int before = Triangles; object info;
                Bodies(c.GetBodies3((int)swBodyType_e.swSolidBody, out info), t, false, false);
                Bodies(c.GetBodies3((int)swBodyType_e.swSheetBody, out info), t, true, true); // this list also holds hidden construction surfaces
                if (Triangles == before) Add(c.GetTessTriangles(true) as float[], c.GetTessNorms() as float[], t, false); // lightweight components
                if (Triangles == before) Skipped++;
            }
        }

        static double Diagonal(double[] b)
        {
            if (b == null || b.Length < 6) return 1e9;
            double x = b[3] - b[0], y = b[4] - b[1], z = b[5] - b[2]; return Math.Sqrt(x * x + y * y + z * z);
        }

        void Bodies(object bodies, double[] t, bool sheets, bool onlyVisible)
        {
            object[] list = bodies as object[]; if (list == null) return;
            foreach (object o in list)
            {
                Body2 body = o as Body2; object[] faces = body == null ? null : body.GetFaces() as object[]; if (faces == null) continue;
                if (onlyVisible && !body.Visible) continue;
                bool open = sheets && IsOpen(body);
                foreach (object f in faces) { Face2 face = (Face2)f; Add(face.GetTessTriangles(true) as float[], face.GetTessNorms() as float[], t, open); }
            }
        }

        // A surface body with a free edge is open. One without, such as a knitted closed skin, encloses a volume like a solid.
        static bool IsOpen(Body2 body)
        {
            object[] edges = body.GetEdges() as object[]; if (edges == null) return false;
            foreach (object o in edges)
            {
                object[] sides = ((Edge)o).GetTwoAdjacentFaces2() as object[];
                if (sides == null || sides.Length < 2 || sides[0] == null || sides[1] == null) return true;
            }
            return false;
        }

        void Add(float[] p, float[] n, double[] t, bool sheet)
        {
            if (p == null || p.Length < 9) return;
            int len = p.Length / 9 * 9; bool has = n != null && n.Length >= len;
            float[] P = new float[len], N = new float[len];
            bool mirrored = false;
            if (t != null) mirrored = t[0] * (t[4] * t[8] - t[5] * t[7]) - t[1] * (t[3] * t[8] - t[5] * t[6]) + t[2] * (t[3] * t[7] - t[4] * t[6]) < 0;
            for (int i = 0; i < len; i += 3)
            {
                double x = p[i], y = p[i + 1], z = p[i + 2], a = has ? n[i] : 0, b = has ? n[i + 1] : 0, c = has ? n[i + 2] : 0;
                if (t != null)
                {
                    double s = t.Length > 12 && t[12] != 0 ? t[12] : 1, X = x, Y = y, Z = z, A = a, B = b, C = c;
                    x = s * (X * t[0] + Y * t[3] + Z * t[6]) + t[9]; y = s * (X * t[1] + Y * t[4] + Z * t[7]) + t[10]; z = s * (X * t[2] + Y * t[5] + Z * t[8]) + t[11];
                    a = A * t[0] + B * t[3] + C * t[6]; b = A * t[1] + B * t[4] + C * t[7]; c = A * t[2] + B * t[5] + C * t[8];
                }
                P[i] = (float)x; P[i + 1] = (float)y; P[i + 2] = (float)z; N[i] = (float)a; N[i + 1] = (float)b; N[i + 2] = (float)c;
            }
            for (int i = 0; i < len; i += 9)
            {
                double ux = P[i + 3] - P[i], uy = P[i + 4] - P[i + 1], uz = P[i + 5] - P[i + 2], vx = P[i + 6] - P[i], vy = P[i + 7] - P[i + 1], vz = P[i + 8] - P[i + 2];
                double cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
                bool flip = has ? cx * (N[i] + N[i + 3] + N[i + 6]) + cy * (N[i + 1] + N[i + 4] + N[i + 7]) + cz * (N[i + 2] + N[i + 5] + N[i + 8]) < 0 : mirrored;
                if (flip) for (int k = 0; k < 3; k++) { Swap(P, i + 3 + k, i + 6 + k); Swap(N, i + 3 + k, i + 6 + k); } // every triangle faces outward
                if (has) continue;
                double l = Math.Sqrt(cx * cx + cy * cy + cz * cz); if (l == 0) l = 1; if (flip) l = -l;
                for (int k = 0; k < 9; k += 3) { N[i + k] = (float)(cx / l); N[i + k + 1] = (float)(cy / l); N[i + k + 2] = (float)(cz / l); }
            }
            (sheet ? sheetPos : pos).Add(P); (sheet ? sheetNrm : nrm).Add(N); Triangles += len / 9; if (sheet) Sheets += len / 9;
        }
        static void Swap(float[] a, int i, int j) { float v = a[i]; a[i] = a[j]; a[j] = v; }

        public uint Hash()
        {
            uint h = 2166136261;
            foreach (List<float[]> set in new[] { pos, sheetPos }) { foreach (float[] p in set) for (int i = 0; i < p.Length; i++) unchecked { h = (h ^ (uint)(int)Math.Round(p[i] * 1e6)) * 16777619; } unchecked { h = (h ^ (uint)set.Count) * 16777619; } }
            return h;
        }

        // 'FLW2', triangle count, how many of them (the last ones) are open surfaces, positions in metres, normals.
        public string Save(string folder)
        {
            foreach (string old in Directory.GetFiles(folder, "*.bin")) { try { File.Delete(old); } catch (IOException) { } catch (UnauthorizedAccessException) { } }
            string name = Guid.NewGuid().ToString("N") + ".bin";
            using (BinaryWriter w = new BinaryWriter(new BufferedStream(File.Create(Path.Combine(folder, name)), 1 << 20)))
            {
                w.Write(0x32574c46); w.Write(Triangles); w.Write(Sheets);
                foreach (List<float[]> set in new[] { pos, sheetPos, nrm, sheetNrm }) foreach (float[] a in set) { byte[] b = new byte[a.Length * 4]; Buffer.BlockCopy(a, 0, b, 0, b.Length); w.Write(b); }
            }
            return name;
        }
    }

    // The task pane itself: a browser control showing the local page that runs the simulation.
    sealed class Pane : UserControl
    {
        const string Host = "flowpane.example"; // a private name that only maps to the folder below
        readonly WebView2 web = new WebView2();
        readonly Label label = new Label();
        readonly Action refresh; readonly Action<string> tell; readonly IntPtr owner; readonly string site = Path.Combine(Log.Data, "web");
        Form window;
        public bool Ready { get; private set; }
        public string MeshFolder { get { return Path.Combine(site, "mesh"); } }

        public Pane(Action refresh, Action<string> tell, IntPtr owner)
        {
            this.refresh = refresh; this.tell = tell; this.owner = owner; BackColor = Color.FromArgb(19, 23, 28); ForeColor = Color.White;
            label.Dock = DockStyle.Fill; label.TextAlign = ContentAlignment.MiddleCenter; label.Text = "Starting…"; label.Padding = new Padding(16);
            web.Dock = DockStyle.Fill; web.DefaultBackgroundColor = BackColor; web.Visible = false; Controls.Add(web); Controls.Add(label);
        }

        public async void Begin()
        {
            try { await BeginCore(); }
            catch (WebView2RuntimeNotFoundException) { label.Text = "Install the Microsoft Edge WebView2 Runtime, then restart SOLIDWORKS."; }
            catch (Exception e) { Log.Write(e); label.Text = "The pane could not start.\n" + e.Message; }
        }

        async Task BeginCore()
        {
            Directory.CreateDirectory(MeshFolder);
            foreach (string f in Directory.GetFiles(Path.Combine(Addin.Folder, "web")))
            {
                string copy = Path.Combine(site, Path.GetFileName(f)); // keep a newer page that was put there as an update
                if (!File.Exists(copy) || File.GetLastWriteTimeUtc(f) > File.GetLastWriteTimeUtc(copy)) File.Copy(f, copy, true);
            }
            try { CoreWebView2Environment.SetLoaderDllFolderPath(Addin.Folder); } catch (InvalidOperationException) { } // already loaded
            CoreWebView2EnvironmentOptions o = new CoreWebView2EnvironmentOptions("--force_high_performance_gpu");
            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Log.Data, "browser"), o);
            await web.EnsureCoreWebView2Async(env);
            CoreWebView2 core = web.CoreWebView2;
            core.SetVirtualHostNameToFolderMapping(Host, site, CoreWebView2HostResourceAccessKind.DenyCors);
            core.Settings.AreDefaultContextMenusEnabled = false; core.Settings.IsStatusBarEnabled = false; core.Settings.IsZoomControlEnabled = false;
            // The page never leaves this folder.
            core.NavigationStarting += delegate(object s, CoreWebView2NavigationStartingEventArgs e) { if (!e.Uri.StartsWith("https://" + Host + "/", StringComparison.Ordinal) && !e.Uri.StartsWith("blob:https://" + Host + "/", StringComparison.Ordinal)) e.Cancel = true; };
            core.NewWindowRequested += delegate(object s, CoreWebView2NewWindowRequestedEventArgs e) { e.Handled = true; };
            core.WebMessageReceived += OnMessage;
            core.ProcessFailed += delegate(object s, CoreWebView2ProcessFailedEventArgs e) { Log.Write("browser process: " + e.ProcessFailedKind); if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) core.Reload(); };
            core.Navigate("https://" + Host + "/index.html");
            label.Visible = false; web.Visible = true;
        }

        void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            string m = e.TryGetWebMessageAsString();
            if (m == "ready") { Ready = true; tell(m); refresh(); }
            else if (m == "refresh") refresh();
            else if (m == "popout") PopOut();
            else if (m != null && m.StartsWith("follow", StringComparison.Ordinal)) tell(m);
        }

        public void Send(string json) { if (Ready && web.CoreWebView2 != null) web.CoreWebView2.PostWebMessageAsJson(json); }

        void PopOut()
        {
            if (window != null) { window.Close(); return; } // the same button puts it back
            window = new Form { Text = "Flow Pane", StartPosition = FormStartPosition.CenterScreen, ClientSize = new Size(1280, 800), BackColor = BackColor, ShowInTaskbar = false };
            window.Controls.Add(web); label.Text = "Showing in its own window."; label.Visible = true;
            window.FormClosing += delegate { label.Visible = false; Controls.Add(web); web.BringToFront(); window = null; };
            window.Show(new Owner(owner));
        }
        sealed class Owner : IWin32Window { readonly IntPtr h; public Owner(IntPtr h) { this.h = h; } public IntPtr Handle { get { return h; } } }

        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out Rect r);
        struct Rect { public int L, T, R, B; }
        public bool OnScreen
        {
            get
            {
                if (IsIconic(owner)) return false; IntPtr h = window != null ? window.Handle : Handle; Rect r;
                return IsWindowVisible(h) && GetClientRect(h, out r) && r.R > 40 && r.B > 40;
            }
        }

        public void Close() { Ready = false; if (window != null) window.Close(); web.Dispose(); Dispose(); }
    }
}
