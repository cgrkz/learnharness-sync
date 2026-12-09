// Test-only page instrumentation for dictation (see scripts/dictation-standin.mjs).
// Evaluated in the LearnHarness page (Mac browser or the phone's WebView over
// DevTools). It changes nothing in the app's code:
//  - the Deepgram WebSocket (wss://api.deepgram.com/...) goes to the stand-in
//    on 127.0.0.1:18765 (adb reverse on the phone);
//  - /api/stt/token answers with a dummy token (no Deepgram key exists);
//  - window.__lhUseSample(true) makes getUserMedia return the stand-in's
//    sample.wav as the "microphone"; false (default) keeps the real mic.
(() => {
	if (window.__lhStandin) return "already";
	const STANDIN = "127.0.0.1:18765";
	const NativeWS = window.WebSocket;
	function StandinWS(url, protocols) {
		const u = String(url);
		const prefix = "wss://api.deepgram.com/";
		return new NativeWS(u.startsWith(prefix) ? `ws://${STANDIN}/${u.slice(prefix.length)}` : u, protocols);
	}
	StandinWS.prototype = NativeWS.prototype;
	for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) StandinWS[k] = NativeWS[k];
	window.WebSocket = StandinWS;

	const nativeFetch = window.fetch.bind(window);
	window.fetch = (input, init) => (String((input && input.url) || input).includes("/api/stt/token")
		? Promise.resolve(new Response(JSON.stringify({ token: "standin" }), { status: 200, headers: { "content-type": "application/json" } }))
		: nativeFetch(input, init));

	const nativeGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
	let useSample = false;
	window.__lhUseSample = (on) => { useSample = !!on; return useSample; };
	navigator.mediaDevices.getUserMedia = async (constraints) => {
		if (!useSample) return nativeGUM(constraints);
		const ctx = new AudioContext();
		const data = await (await nativeFetch(`http://${STANDIN}/sample.wav`)).arrayBuffer();
		const buffer = await ctx.decodeAudioData(data);
		const dest = ctx.createMediaStreamDestination();
		const src = ctx.createBufferSource();
		src.buffer = buffer;
		src.connect(dest);
		await ctx.resume();
		setTimeout(() => src.start(), 400);
		window.__lhSampleSeconds = buffer.duration;
		return dest.stream;
	};
	window.__lhStandin = true;
	return "installed";
})();
