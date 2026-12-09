#!/usr/bin/env node
// A local stand-in for Deepgram's streaming API, for testing dictation on the
// phone without a Deepgram key. It speaks the protocol components/dictation.tsx
// uses (wss /v1/listen, "bearer" subprotocol, binary linear16 16 kHz mono
// frames, {"type":"CloseStream"}), transcribes what it received with a local
// Whisper model (Transformers.js), answers with a Deepgram "Results" message
// and closes normally (1000), the way Deepgram does.
//
//   STT_MODULES=<dir with node_modules/@huggingface/transformers> \
//     node scripts/dictation-standin.mjs [port] [sample.wav]
//
// GET /sample.wav serves a test recording (CORS-open) for audio injection.
// Every received stream is saved as WAV in $OUT (default: ./dictation-out).
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const require = createRequire(path.join(ROOT, "upstream", "package.json"));
const { WebSocketServer } = require("ws");

const port = Number(process.argv[2] ?? 18765);
const sample = process.argv[3];
const OUT = process.env.OUT ?? path.join(process.cwd(), "dictation-out");
fs.mkdirSync(OUT, { recursive: true });

const transformers = await import(pathToFileURL(path.join(process.env.STT_MODULES, "node_modules/@huggingface/transformers/dist/transformers.node.mjs")).href);
const asr = await transformers.pipeline("automatic-speech-recognition", process.env.STT_MODEL ?? "onnx-community/whisper-base.en");
console.log(`[standin] whisper ready`);

function wav(pcm) {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4); header.write("WAVE", 8);
	header.write("fmt ", 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
	header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
	header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

const server = http.createServer((req, res) => {
	if (req.url === "/sample.wav" && sample) {
		res.writeHead(200, { "content-type": "audio/wav", "access-control-allow-origin": "*" });
		fs.createReadStream(sample).pipe(res);
		return;
	}
	res.writeHead(404).end();
});
const wss = new WebSocketServer({
	server,
	handleProtocols: (protocols) => (protocols.has("bearer") ? "bearer" : false),
});

let n = 0;
wss.on("connection", (ws, req) => {
	const id = ++n;
	const url = new URL(req.url, "http://x");
	console.log(`[standin] #${id} ${url.pathname} encoding=${url.searchParams.get("encoding")} rate=${url.searchParams.get("sample_rate")} lang=${url.searchParams.get("language")} protocol=${ws.protocol}`);
	const chunks = [];
	ws.on("message", async (data, isBinary) => {
		if (isBinary) { chunks.push(Buffer.from(data)); return; }
		const msg = JSON.parse(String(data));
		if (msg.type !== "CloseStream") return;
		const pcm = Buffer.concat(chunks);
		const samples = new Float32Array(pcm.length / 2);
		let sum = 0;
		for (let i = 0; i < samples.length; i++) { samples[i] = pcm.readInt16LE(i * 2) / 32768; sum += samples[i] ** 2; }
		const rms = Math.sqrt(sum / Math.max(1, samples.length));
		const file = path.join(OUT, `stream-${id}.wav`);
		fs.writeFileSync(file, wav(pcm));
		const { text } = await asr(samples);
		const transcript = String(text ?? "").trim();
		console.log(`[standin] #${id} received ${(samples.length / 16000).toFixed(2)} s, rms ${rms.toFixed(4)}, saved ${file}`);
		console.log(`[standin] #${id} transcript: ${JSON.stringify(transcript)}`);
		ws.send(JSON.stringify({
			type: "Results", is_final: true, speech_final: true, from_finalize: true,
			channel: { alternatives: [{ transcript, confidence: 0.9 }] },
		}));
		ws.close(1000);
	});
});
server.listen(port, "127.0.0.1", () => console.log(`[standin] listening on 127.0.0.1:${port}`));
