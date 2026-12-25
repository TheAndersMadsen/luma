import AVFoundation
import LumaCompanionKit
import SwiftUI

/// Scans, or takes as pasted text, the pairing code Center shows over USB.
struct PairView: View {
    @EnvironmentObject private var link: PinLink
    @Environment(\.dismiss) private var dismiss
    @State private var pasted = ""
    @State private var rejected = false
    @State private var storeFailed = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    CodeScanner { accept($0) }
                        .frame(height: 280)
                        .clipShape(RoundedRectangle(cornerRadius: 16))
                        .listRowInsets(EdgeInsets())
                } footer: {
                    Text("In Center, connect your Pin over USB, open Settings → Advanced → Companion app, and choose Pair a phone.")
                }
                Section("Or paste the code") {
                    TextField("luma-pin://pair?…", text: $pasted)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit { accept(pasted) }
                    Button("Pair") { accept(pasted) }.disabled(pasted.isEmpty)
                }
                if rejected {
                    Text("That is not a Luma pairing code.").foregroundStyle(.red)
                }
            }
            .alert("Could not save the pairing on this phone", isPresented: $storeFailed) {
                Button("OK", role: .cancel) {}
            }
            .navigationTitle("Pair your Pin")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
        }
    }

    private func accept(_ text: String) {
        guard let code = PairingCode(uri: text) else {
            rejected = true
            return
        }
        if link.pair(code) {
            dismiss()
        } else {
            storeFailed = true
        }
    }
}

/// A camera preview that reports each QR code's text.
private struct CodeScanner: UIViewRepresentable {
    let onCode: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    func makeUIView(context: Context) -> PreviewView {
        let view = PreviewView()
        view.previewLayer.videoGravity = .resizeAspectFill
        let session = AVCaptureSession()
        view.previewLayer.session = session
        context.coordinator.session = session
        AVCaptureDevice.requestAccess(for: .video) { granted in
            guard granted, let camera = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: camera), session.canAddInput(input)
            else { return }
            let output = AVCaptureMetadataOutput()
            guard session.canAddOutput(output) else { return }
            session.addInput(input)
            session.addOutput(output)
            output.setMetadataObjectsDelegate(context.coordinator, queue: .main)
            output.metadataObjectTypes = [.qr]
            session.startRunning()
        }
        return view
    }

    func updateUIView(_ view: PreviewView, context: Context) {}

    static func dismantleUIView(_ view: PreviewView, coordinator: Coordinator) {
        let session = coordinator.session
        DispatchQueue.global(qos: .userInitiated).async { session?.stopRunning() }
    }

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    final class Coordinator: NSObject, AVCaptureMetadataOutputObjectsDelegate {
        let onCode: (String) -> Void
        var session: AVCaptureSession?

        init(onCode: @escaping (String) -> Void) {
            self.onCode = onCode
        }

        func metadataOutput(
            _ output: AVCaptureMetadataOutput,
            didOutput metadataObjects: [AVMetadataObject],
            from connection: AVCaptureConnection
        ) {
            guard let text = (metadataObjects.first as? AVMetadataMachineReadableCodeObject)?.stringValue else {
                return
            }
            onCode(text)
        }
    }
}
