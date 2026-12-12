import MuseAudio
import MuseCore
import SwiftUI

struct DevicesAndJamSheet: View {
    @Environment(AppState.self) private var appState
    @Environment(\.dismiss) private var dismiss

    @State private var tab: SheetTab = .devices
    @State private var scanning = false
    @State private var announceTarget: MergedPlayerDto?
    @State private var announceText = ""
    @State private var announceVol: Double = 0.7
    @State private var joinCode = ""
    @State private var busyId: String?

    enum SheetTab: String, CaseIterable {
        case devices = "Speakers"
        case jam = "Muse Jam"
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("Mode", selection: $tab) {
                    ForEach(SheetTab.allCases, id: \.self) { t in
                        Text(t.rawValue).tag(t)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)

                if tab == .devices {
                    devicesList
                } else {
                    jamView
                }
            }
            .background(MuseTheme.background.ignoresSafeArea())
            .navigationTitle("Connect & Multi-Room")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        Task { await scanLan() }
                    } label: {
                        if scanning { ProgressView() } else { Label("Scan", systemImage: "dot.radiowaves.left.and.right") }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task {
                await appState.refreshPlayersAndJams()
            }
        }
    }

    private var devicesList: some View {
        ScrollView {
            VStack(spacing: 12) {
                if let target = announceTarget {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Announce → \(target.name)")
                            .font(.subheadline.bold())
                        TextField("Dinner is ready! (blank = chime)", text: $announceText)
                            .padding(10)
                            .background(MuseTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 8))
                        HStack {
                            Text("Volume \(Int(announceVol * 100))%").font(.caption)
                            Slider(value: $announceVol, in: 0.1...1.0, step: 0.05)
                        }
                        HStack {
                            Button("Send") {
                                Task {
                                    await appState.sendAnnouncement(playerId: target.id, text: announceText, volume: announceVol)
                                    announceText = ""
                                    announceTarget = nil
                                }
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(MuseTheme.brand)
                            .foregroundStyle(.black)
                            Button("Cancel") { announceTarget = nil }
                                .buttonStyle(.bordered)
                        }
                    }
                    .padding(14)
                    .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                }

                if appState.players.isEmpty {
                    VStack(spacing: 12) {
                        Image(systemName: "hifispeaker.2")
                            .font(.system(size: 40))
                            .foregroundStyle(MuseTheme.secondaryText)
                        Text("No multi-room speakers found yet.")
                            .font(.subheadline)
                            .foregroundStyle(MuseTheme.secondaryText)
                        Button("Scan LAN Speakers") {
                            Task { await scanLan() }
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(MuseTheme.brand)
                        .foregroundStyle(.black)
                    }
                    .padding(.vertical, 36)
                } else {
                    ForEach(appState.players) { p in
                        let isSelf = p.id == appState.selfConnectPlayerId
                        VStack(alignment: .leading, spacing: 10) {
                            HStack {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: 6) {
                                        Text(p.name).font(.headline)
                                        if isSelf {
                                            QualityBadgePill(text: "This Device", isLossless: true)
                                        }
                                    }
                                    HStack(spacing: 6) {
                                        QualityBadgePill(text: p.protocolBadge)
                                        if let track = p.currentTrack {
                                            Text("♪ \(track.title)")
                                                .font(.caption)
                                                .foregroundStyle(MuseTheme.secondaryText)
                                                .lineLimit(1)
                                        }
                                    }
                                }
                                Spacer()
                                if !isSelf && appState.player.currentItem != nil {
                                    Button("Cast Here") {
                                        Task {
                                            busyId = p.id
                                            await appState.transferPlayback(to: p)
                                            busyId = nil
                                        }
                                    }
                                    .buttonStyle(.borderedProminent)
                                    .tint(MuseTheme.brand)
                                    .foregroundStyle(.black)
                                    .controlSize(.small)
                                    .disabled(busyId == p.id)
                                }
                            }

                            HStack(spacing: 10) {
                                Button {
                                    Task {
                                        await appState.sendSpeakerAction(
                                            playerId: p.id,
                                            command: ConnectCommandPayload(action: p.state == "playing" ? "pause" : "resume")
                                        )
                                    }
                                } label: {
                                    Image(systemName: p.state == "playing" ? "pause.fill" : "play.fill")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)

                                Image(systemName: p.muted ? "speaker.slash.fill" : "speaker.wave.2.fill")
                                    .font(.caption)
                                    .foregroundStyle(MuseTheme.secondaryText)

                                Slider(
                                    value: Binding(
                                        get: { p.volume },
                                        set: { v in
                                            Task {
                                                await appState.sendSpeakerAction(
                                                    playerId: p.id,
                                                    command: ConnectCommandPayload(action: "volume", volume: v)
                                                )
                                            }
                                        }
                                    ),
                                    in: 0...1
                                )

                                Button {
                                    announceTarget = p
                                } label: {
                                    Image(systemName: "megaphone.fill")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .accessibilityLabel("Announce on \(p.name)")

                                if p.supportsGrouping {
                                    let peers = appState.players.filter { $0.id != p.id && $0.supportsGrouping && $0.primaryProtocol == p.primaryProtocol }
                                    if !peers.isEmpty {
                                        Menu {
                                            ForEach(peers) { coord in
                                                Button("Group with \(coord.name)") {
                                                    Task {
                                                        await appState.sendSpeakerAction(
                                                            playerId: p.id,
                                                            command: ConnectCommandPayload(action: "group", coordinatorId: coord.id)
                                                        )
                                                    }
                                                }
                                            }
                                            if p.groupCoordinatorId != nil {
                                                Button("Ungroup", role: .destructive) {
                                                    Task {
                                                        await appState.sendSpeakerAction(
                                                            playerId: p.id,
                                                            command: ConnectCommandPayload(action: "ungroup")
                                                        )
                                                    }
                                                }
                                            }
                                        } label: {
                                            Image(systemName: "rectangle.3.group")
                                        }
                                        .buttonStyle(.bordered)
                                        .controlSize(.small)
                                    }
                                }
                            }
                        }
                        .padding(14)
                        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                    }
                }
            }
            .padding(16)
        }
    }

    private var jamView: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let jam = appState.activeJam {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(jam.title).font(.headline)
                                Text("Code: \(jam.code) · \(jam.participants.count) listening")
                                    .font(.caption)
                                    .foregroundStyle(MuseTheme.brand)
                            }
                            Spacer()
                            Button("Copy Code") {
                                UIPasteboard.general.string = jam.code
                                appState.showToast("Copied Jam code \(jam.code)")
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        Button("End / Leave Jam", role: .destructive) {
                            Task { await appState.leaveOrEndJam() }
                        }
                        .buttonStyle(.bordered)
                    }
                    .padding(14)
                    .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                } else {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("Start a Collaborative Muse Jam")
                            .font(.headline)
                        Text("Queue songs together live on your home speakers or phones with a 6-character room code.")
                            .font(.caption)
                            .foregroundStyle(MuseTheme.secondaryText)
                        Button {
                            Task { await appState.startJam() }
                        } label: {
                            Label("Start Muse Jam", systemImage: "person.2.wave.2.fill")
                                .font(.headline)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(MuseTheme.brand)
                        .foregroundStyle(.black)

                        Divider().overlay(.white.opacity(0.1))

                        HStack {
                            TextField("Enter 6-char Jam code", text: $joinCode)
                                .textInputAutocapitalization(.characters)
                                .autocorrectionDisabled()
                                .padding(10)
                                .background(MuseTheme.surfaceElevated, in: RoundedRectangle(cornerRadius: 8))
                            Button("Join") {
                                Task {
                                    await appState.joinJam(code: joinCode)
                                    joinCode = ""
                                }
                            }
                            .buttonStyle(.bordered)
                            .disabled(joinCode.trimmingCharacters(in: .whitespaces).count < 4)
                        }
                    }
                    .padding(14)
                    .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 14))
                }

                if !appState.jams.isEmpty {
                    Text("Active Household Jams").font(.subheadline.bold())
                    ForEach(appState.jams) { j in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(j.title).font(.subheadline.weight(.semibold))
                                Text("Host: \(j.hostName) · Code \(j.code)").font(.caption).foregroundStyle(MuseTheme.secondaryText)
                            }
                            Spacer()
                            Button("Join") {
                                Task { await appState.joinJam(code: j.code) }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                        .padding(12)
                        .background(MuseTheme.surface, in: RoundedRectangle(cornerRadius: 12))
                    }
                }
            }
            .padding(16)
        }
    }

    private func scanLan() async {
        scanning = true
        defer { scanning = false }
        await appState.discoverPlayers()
    }
}
