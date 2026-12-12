import AVFoundation
import MuseCore
import SwiftUI

struct OnboardingView: View {
    @Environment(AppState.self) private var appState
    @StateObject private var bonjour = MuseBonjourScanner()

    @State private var mode: AuthMode = .pair
    @State private var showScanner = false
    @State private var pairUriOrCode = ""
    @State private var serverUrl = ""
    @State private var username = ""
    @State private var password = ""
    @State private var busy = false
    @State private var errorText: String?

    enum AuthMode: String, CaseIterable {
        case pair = "QR / Code"
        case login = "Password"
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 24) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 10) {
                            Image(systemName: "waveform.circle.fill")
                                .font(.system(size: 38))
                                .foregroundStyle(MuseTheme.brand)
                            Text("Muse Music")
                                .font(.largeTitle.bold())
                        }
                        Text("Lossless local streaming, Sweet Fades, synced karaoke lyrics, and multi-room audio from your Muse 360 server.")
                            .font(.subheadline)
                            .foregroundStyle(MuseTheme.secondaryText)
                    }

                    Picker("Connection Mode", selection: $mode) {
                        ForEach(AuthMode.allCases, id: \.self) { m in
                            Text(m.rawValue).tag(m)
                        }
                    }
                    .pickerStyle(.segmented)

                    if mode == .pair {
                        VStack(alignment: .leading, spacing: 14) {
                            Button {
                                showScanner = true
                            } label: {
                                Label("Scan Pairing QR Code", systemImage: "qrcode.viewfinder")
                                    .font(.headline)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 14)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(MuseTheme.brand)
                            .foregroundStyle(.black)

                            Text("Open Muse Web → Music → Health & Mobile → Pair Mobile Device to display your QR code.")
                                .font(.caption)
                                .foregroundStyle(MuseTheme.secondaryText)

                            Divider().overlay(.white.opacity(0.1))

                            TextField("Paste musemusic://pair?... URI or code", text: $pairUriOrCode)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .padding(12)
                                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 10))

                            if !pairUriOrCode.lowercased().hasPrefix("musemusic://") {
                                TextField("Server URL (e.g. http://192.168.1.50:4000)", text: $serverUrl)
                                    .keyboardType(.URL)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .padding(12)
                                    .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 10))
                            }

                            Button {
                                Task { await submitPairCode() }
                            } label: {
                                if busy {
                                    ProgressView().frame(maxWidth: .infinity).padding(.vertical, 6)
                                } else {
                                    Text("Pair Device").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                                }
                            }
                            .buttonStyle(.bordered)
                            .disabled(busy || pairUriOrCode.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 12) {
                            TextField("Server URL (e.g. https://music.example.com)", text: $serverUrl)
                                .keyboardType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .padding(12)
                                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 10))

                            TextField("Username or email", text: $username)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .padding(12)
                                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 10))

                            SecureField("Password", text: $password)
                                .padding(12)
                                .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 10))

                            Button {
                                Task { await submitLogin() }
                            } label: {
                                if busy {
                                    ProgressView().frame(maxWidth: .infinity).padding(.vertical, 8)
                                } else {
                                    Text("Sign In").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 8)
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(MuseTheme.brand)
                            .foregroundStyle(.black)
                            .disabled(busy || serverUrl.isEmpty || username.isEmpty || password.isEmpty)
                        }
                    }

                    if let errorText {
                        Text(errorText)
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }

                    // Local Wi-Fi Bonjour Auto-Discovery
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Label("Nearby LAN Servers", systemImage: "wifi")
                                .font(.headline)
                            Spacer()
                            if bonjour.isScanning {
                                ProgressView().controlSize(.small)
                            }
                        }
                        if bonjour.servers.isEmpty {
                            Text("Listening for local Muse servers over Bonjour (_muse._tcp)…")
                                .font(.caption)
                                .foregroundStyle(MuseTheme.secondaryText)
                        } else {
                            ForEach(bonjour.servers) { srv in
                                Button {
                                    serverUrl = srv.url
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(srv.name).font(.subheadline.bold())
                                            Text(srv.url).font(.caption).foregroundStyle(MuseTheme.secondaryText)
                                        }
                                        Spacer()
                                        Image(systemName: "arrow.up.right.circle")
                                    }
                                    .padding(12)
                                    .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 10))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .padding(.top, 8)
                }
                .padding(20)
            }
            .background(MuseTheme.background.ignoresSafeArea())
            .onAppear { bonjour.start() }
            .onDisappear { bonjour.stop() }
            .sheet(isPresented: $showScanner) {
                QRScannerSheet { scanned in
                    showScanner = false
                    pairUriOrCode = scanned
                    Task { await submitPairCode() }
                }
            }
        }
    }

    private func submitPairCode() async {
        busy = true
        errorText = nil
        defer { busy = false }
        let input = pairUriOrCode.trimmingCharacters(in: .whitespacesAndNewlines)
        if let parsed = PairingURIParser.parse(input) {
            await appState.redeemPairing(parsed)
            return
        }
        let cleanUrl = serverUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanUrl.isEmpty else {
            errorText = "Enter your Muse Server URL or scan/paste the full musemusic://pair URI."
            return
        }
        let payload = MobilePairingPayload(code: input, lanUrl: cleanUrl, publicUrl: nil, serverName: nil, serverId: nil)
        await appState.redeemPairing(payload)
    }

    private func submitLogin() async {
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            try await appState.login(baseUrl: serverUrl, username: username, password: password)
        } catch {
            errorText = error.localizedDescription
        }
    }
}

private struct QRScannerSheet: View {
    @Environment(\.dismiss) private var dismiss
    let onScanned: (String) -> Void

    var body: some View {
        NavigationStack {
            ZStack {
                QRCameraPreview(onFound: onScanned)
                    .ignoresSafeArea()
                RoundedRectangle(cornerRadius: 20)
                    .stroke(MuseTheme.brand, lineWidth: 3)
                    .frame(width: 240, height: 240)
            }
            .navigationTitle("Scan Muse QR")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
    }
}

private struct QRCameraPreview: UIViewControllerRepresentable {
    let onFound: (String) -> Void

    func makeUIViewController(context: Context) -> QRScannerController {
        let vc = QRScannerController()
        vc.onFound = onFound
        return vc
    }

    func updateUIViewController(_ uiViewController: QRScannerController, context: Context) {}
}

private final class QRScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onFound: ((String) -> Void)?
    private let session = AVCaptureSession()
    private var didEmit = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              session.canAddInput(input) else {
            let label = UILabel()
            label.text = "Camera unavailable on this device.\nPaste the pairing URI or code instead."
            label.textColor = .secondaryLabel
            label.numberOfLines = 0
            label.textAlignment = .center
            label.frame = view.bounds
            label.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            view.addSubview(label)
            return
        }
        session.addInput(input)
        let output = AVCaptureMetadataOutput()
        if session.canAddOutput(output) {
            session.addOutput(output)
            output.setMetadataObjectsDelegate(self, queue: .main)
            output.metadataObjectTypes = [.qr]
        }
        let preview = AVCaptureVideoPreviewLayer(session: session)
        preview.frame = view.layer.bounds
        preview.videoGravity = .resizeAspectFill
        view.layer.addSublayer(preview)
        let capSession = session
        DispatchQueue.global(qos: .userInitiated).async {
            capSession.startRunning()
        }
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        let capSession = session
        DispatchQueue.global(qos: .userInitiated).async {
            capSession.stopRunning()
        }
    }

    nonisolated func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let first = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let str = first.stringValue else { return }
        Task { @MainActor [weak self] in
            guard let self, !self.didEmit else { return }
            self.didEmit = true
            self.onFound?(str)
        }
    }
}
