// Roam page, slice 1: viewer only. Plain JS, no framework, no inline script (CSP default-src 'self').
// This page is served over http inside WireGuard, which is not a secure context, so there is
// no crypto.subtle: SHA-256 and HMAC are written out below and checked against node:crypto in roam.test.ts.
(function () {
	function sha256(m) {
		const K = [];
		const H = [];
		let n = 0;
		for (let p = 2; n < 64; p++) {
			let i = 2;
			while (i * i <= p && p % i) i++;
			if (i * i > p) {
				if (n < 8) H[n] = ((Math.pow(p, 0.5) % 1) * 4294967296) | 0;
				K[n++] = ((Math.pow(p, 1 / 3) % 1) * 4294967296) | 0;
			}
		}
		const len = m.length;
		const total = ((len + 9 + 63) >> 6) << 6;
		const b = new Uint8Array(total);
		b.set(m);
		b[len] = 0x80;
		const dv = new DataView(b.buffer);
		dv.setUint32(total - 8, Math.floor((len * 8) / 4294967296));
		dv.setUint32(total - 4, (len * 8) >>> 0);
		const w = new Array(64);
		const rr = function (x, c) { return (x >>> c) | (x << (32 - c)); };
		for (let o = 0; o < total; o += 64) {
			for (let i = 0; i < 16; i++) w[i] = dv.getUint32(o + i * 4);
			for (let i = 16; i < 64; i++) {
				const s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
				const s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
				w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
			}
			let v = H.slice();
			for (let i = 0; i < 64; i++) {
				const t1 = (v[7] + (rr(v[4], 6) ^ rr(v[4], 11) ^ rr(v[4], 25)) + ((v[4] & v[5]) ^ (~v[4] & v[6])) + K[i] + w[i]) | 0;
				const t2 = ((rr(v[0], 2) ^ rr(v[0], 13) ^ rr(v[0], 22)) + ((v[0] & v[1]) ^ (v[0] & v[2]) ^ (v[1] & v[2]))) | 0;
				v = [(t1 + t2) | 0, v[0], v[1], v[2], (v[3] + t1) | 0, v[4], v[5], v[6]];
			}
			for (let j = 0; j < 8; j++) H[j] = (H[j] + v[j]) | 0;
		}
		const out = new Uint8Array(32);
		const od = new DataView(out.buffer);
		for (let j = 0; j < 8; j++) od.setUint32(j * 4, H[j]);
		return out;
	}
	function utf8(s) { return new TextEncoder().encode(s); }
	function hmacHex(key, msg) {
		let k = utf8(key);
		if (k.length > 64) k = sha256(k);
		const ip = new Uint8Array(64);
		const op = new Uint8Array(64);
		for (let i = 0; i < 64; i++) {
			const c = k[i] || 0;
			ip[i] = c ^ 0x36;
			op[i] = c ^ 0x5c;
		}
		const m = utf8(msg);
		const a = new Uint8Array(64 + m.length);
		a.set(ip);
		a.set(m, 64);
		const inner = sha256(a);
		const b = new Uint8Array(96);
		b.set(op);
		b.set(inner, 64);
		return Array.prototype.map.call(sha256(b), function (x) { return ("0" + x.toString(16)).slice(-2); }).join("");
	}
	if (typeof window === "undefined") { module.exports = { sha256: sha256, hmacHex: hmacHex }; return; }

	var $ = function (id) { return document.getElementById(id); };
	var KEY = "roam.device";
	var ws = null;
	var attached = null;
	var stream = null;
	var outcome = null;
	var wasOpen = false;
	var pairing = false;
	var follow = true;
	var retries = 0;
	var timer = null;
	var stopTimer = null;
	var BACKOFF = [1000, 2000, 4000, 8000, 15000, 30000];

	function say(t) { $("status").textContent = t; }
	function announce(t) { $("announce").textContent = ""; setTimeout(function () { $("announce").textContent = t; }, 50); }
	function show(id, on) { $(id).hidden = !on; }
	function focusOn(id) { var e = $(id); if (e && e.focus) e.focus(); }
	function device() { try { return JSON.parse(localStorage.getItem(KEY) || "null"); } catch (e) { return null; } }
	function nearBottom() { var l = $("log"); return l.scrollHeight - l.scrollTop - l.clientHeight < 40; }
	function toBottom() { var l = $("log"); l.scrollTop = l.scrollHeight; follow = true; show("newmsg", false); }
	function line(cls, text) {
		var d = document.createElement("div");
		d.className = cls; d.textContent = text; // textContent only: transcript text is never HTML
		$("log").appendChild(d);
		if (follow) toBottom(); else show("newmsg", true);
		return d;
	}
	function plainError(m) {
		if (m === "session not found") return "That session has ended on your Mac.";
		return "Something did not work. Try again.";
	}

	// Offline: say so plainly, keep the transcript on screen (dimmed), retry with backoff.
	function offline(text) {
		cancelStop(); show("stop", false); // a pending Stop confirm must not bring Stop back while offline
		$("log").className = "offline";
		show("sessions", false);
		show("offline", true); show("repair", false);
		show("leave", false);
		say(text);
		if (timer) clearTimeout(timer);
		var wait = BACKOFF[Math.min(retries, BACKOFF.length - 1)];
		retries++;
		timer = setTimeout(function () { connect(); }, wait);
	}
	function online() {
		retries = 0; if (timer) clearTimeout(timer); timer = null;
		$("log").className = "";
		show("offline", false);
		show("stop", true); show("leave", true);
	}
	function stopRetrying() { if (timer) clearTimeout(timer); timer = null; }

	function connect(onOpen) {
		if (ws && ws.readyState <= 1) { try { ws.onclose = null; ws.close(); } catch (e) { /* gone */ } }
		outcome = null; wasOpen = false;
		var sock = new WebSocket("ws://" + location.host + "/roam/ws");
		ws = sock;
		sock.onopen = function () { wasOpen = true; if (onOpen) onOpen(); };
		sock.onmessage = function (ev) { if (sock === ws) onFrame(JSON.parse(ev.data)); };
		sock.onclose = function () { if (sock === ws) onClose(); };
	}
	function onClose() {
		// A refusal or a pairing answer already said why; never overwrite it with a generic line.
		if (outcome) return;
		if (pairing) {
			pairing = false; $("pairgo").disabled = false;
			say(wasOpen ? "That code is not open any more. Ask your Mac for a new one with /roam pair." : "Can't reach your Mac. Check it is awake and on your network, then try again.");
			return;
		}
		offline("Can't reach your Mac. Check it is awake and on your network. Trying again soon.");
	}
	function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

	function showPair(msg) {
		stopRetrying(); show("offline", false); show("sessions", false); show("view", false);
		show("pair", true); $("pairgo").disabled = false; say(msg); focusOn("code");
	}
	function onFrame(f) {
		switch (f.type) {
			case "roam:challenge": {
				const dev = device();
				if (!dev) return;
				send({ type: "roam:auth", deviceId: dev.deviceId, role: "viewer",
					mac: hmacHex(dev.secret, "roam1|" + f.nonce + "|" + f.connId + "|viewer|" + dev.deviceId) });
				break;
			}
			case "roam:ready":
				online(); say("Connected to your Mac. Watching only.");
				if (attached) send({ type: "session:attach", sessionId: attached });
				else send({ type: "session:list" });
				break;
			case "roam:pair-wait": say("Code accepted. Waiting for your Mac to say yes."); break;
			case "roam:paired":
				outcome = "paired"; pairing = false;
				localStorage.setItem(KEY, JSON.stringify({ deviceId: f.deviceId, secret: f.secret }));
				show("pair", false); say("Paired. Opening your sessions."); connect();
				break;
			case "roam:pair-bad": outcome = "bad"; pairing = false; $("pairgo").disabled = false; say("That code did not work. Check it and try again."); break;
			case "roam:pair-denied":
				outcome = "denied"; pairing = false; $("pairgo").disabled = false;
				say(f.reason === "timeout" ? "No answer from your Mac. Ask for a new code and try again." : "Your Mac said no. Ask for a new code if you want to try again.");
				break;
			case "roam:refused":
				outcome = "refused";
				if (f.reason === "revoked") {
					// Only a removed or expired phone loses its saved key.
					localStorage.removeItem(KEY); attached = null;
					showPair("This phone was removed from your Mac, or its pairing ran out. Pair it again with a new code.");
				} else if (retries < 3) {
					offline("Your Mac did not accept the connection just now. Trying again.");
				} else {
					stopRetrying(); show("offline", true); show("repair", true);
					$("log").className = "offline";
					say("Your Mac is not accepting this phone. Try again, or pair it again.");
				}
				break;
			case "session:list": renderList(f.live || []); break;
			case "session:attached":
				attached = f.sessionId; show("sessions", false); show("view", true);
				$("title").textContent = "Session on your Mac";
				$("log").textContent = ""; stream = null; follow = true;
				f.transcript.forEach(function (m) { line("m-" + m.role, m.content); });
				toBottom();
				if (f.truncated) say("Older messages are not shown.");
				focusOn("title");
				break;
			case "session:detached":
				attached = null; cancelStop(); show("view", false); send({ type: "session:list" });
				break;
			case "event": onEvent(f); break;
			case "error": say(plainError(f.message)); break;
		}
	}
	function onEvent(f) {
		var p = f.payload || {};
		if (p.sessionId !== attached) return;
		if (f.event === "user:message") { stream = null; line("m-user", p.text); announce("New message from your Mac."); }
		else if (f.event === "agent:stream") {
			if (!stream) stream = line("m-assistant", "");
			stream.textContent += p.chunk || "";
			if (follow) toBottom(); else show("newmsg", true);
			if (p.final) { stream = null; announce("Reply finished."); }
		} else if (f.event === "agent:error") { say("Your Mac hit a problem on that turn."); stream = null; }
	}
	function renderList(live) {
		var ul = $("list"); ul.textContent = ""; show("sessions", true);
		if (!live.length) { say("No live sessions to watch. Start one on your Mac, then refresh."); focusOn("sessions-title"); return; }
		say("Pick a session to watch.");
		live.forEach(function (s, i) {
			const li = document.createElement("li");
			const b = document.createElement("button");
			b.type = "button"; b.textContent = (s.title || "Session " + (i + 1)) + " - " + s.messageCount + " messages" + (s.busy ? ", working" : "");
			b.onclick = function () { send({ type: "session:attach", sessionId: s.sessionId }); };
			li.appendChild(b); ul.appendChild(li);
		});
		if (!attached) focusOn("sessions-title");
	}

	$("refresh").onclick = function () { send({ type: "session:list" }); };
	$("leave").onclick = function () { attached = null; send({ type: "session:detach" }); setTimeout(function () { focusOn("sessions-title"); }, 0); };
	$("log").onscroll = function () { follow = nearBottom(); if (follow) show("newmsg", false); };
	$("newmsg").onclick = function () { toBottom(); focusOn("log"); };
	// The one control that changes anything on the Mac asks first, and No is the default.
	function cancelStop() { if (stopTimer) clearTimeout(stopTimer); stopTimer = null; show("confirmstop", false); show("stop", true); }
	$("stop").onclick = function () {
		show("stop", false); show("confirmstop", true); focusOn("stopno");
		stopTimer = setTimeout(function () { cancelStop(); focusOn("stop"); }, 8000);
	};
	$("stopno").onclick = function () { cancelStop(); focusOn("stop"); };
	$("stopyes").onclick = function () { cancelStop(); send({ type: "session:abort" }); announce("Asked your Mac to stop."); focusOn("stop"); };
	$("retry").onclick = function () { retries = 0; stopRetrying(); say("Trying to reach your Mac."); connect(); };
	$("repair").onclick = function () { localStorage.removeItem(KEY); showPair("Enter the code shown on your Mac."); };
	$("pair").onsubmit = function (e) {
		e.preventDefault();
		var msg = { type: "roam:pair", code: $("code").value.trim().toUpperCase(), label: $("label").value.trim() };
		pairing = true; $("pairgo").disabled = true; say("Checking the code.");
		// A stranger socket is closed by the Mac unless a code window is open, so open one per attempt.
		connect(function () { send(msg); });
		pairing = true;
	};
	if (device()) { say("Connecting to your Mac."); connect(); }
	else { show("pair", true); say("Enter the code shown on your Mac."); }
})();
