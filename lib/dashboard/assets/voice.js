'use strict';
// Shared hold-to-record voice dictation binder for the local and Cloud PWAs.
// Uses the Web Speech API when the browser provides it and falls back to a plain
// message when it does not (for example Firefox or some embedded WebViews).
(function (global) {
  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function bindHoldToRecordVoice(btn, inputEl, liveEl, options) {
    if (!btn || !inputEl) return;
    var opts = options || {};
    var notify = typeof opts.notify === 'function' ? opts.notify : function () {};
    var rec = null;
    var holding = false;
    var baseText = '';
    var hideTimer = null;

    function renderLive(finalChunk, interimChunk) {
      if (!liveEl) return;
      liveEl.hidden = false;
      if (!finalChunk && !interimChunk) {
        liveEl.innerHTML = '<span class="voice-dot"></span><span>Listening... release to finish</span>';
        return;
      }
      liveEl.innerHTML =
        '<span class="voice-dot"></span><span>' +
        escapeHtml(finalChunk) +
        (interimChunk ? ' <span class="voice-interim">' + escapeHtml(interimChunk) + '</span>' : '') +
        '</span>';
    }

    function setRecording(active) {
      if (active) btn.classList.add('recording');
      else btn.classList.remove('recording');
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    function scheduleLiveHide() {
      if (!liveEl) return;
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(function () {
        hideTimer = null;
        if (!holding) liveEl.hidden = true;
      }, 900);
    }

    function stopRec(focusInput) {
      if (!holding) return;
      holding = false;
      setRecording(false);
      var current = rec;
      rec = null;
      if (current) {
        try { current.stop(); } catch (e) {}
      }
      scheduleLiveHide();
      if (focusInput !== false) inputEl.focus();
    }

    function startRec(ev) {
      if (holding) return;
      if (ev && ev.type === 'pointerdown' && ev.button > 0) return;
      var SR = global.SpeechRecognition || global.webkitSpeechRecognition;
      if (!SR) {
        notify('Browser speech recognition is unavailable here. Use your device dictation or type your message.', 'warn');
        return;
      }
      if (ev && ev.preventDefault) ev.preventDefault();
      holding = true;
      baseText = inputEl.value.trim();
      if (hideTimer) {
        clearTimeout(hideTimer);
        hideTimer = null;
      }
      setRecording(true);
      renderLive('', '');
      try {
        if (ev && ev.pointerId !== undefined && btn.setPointerCapture) btn.setPointerCapture(ev.pointerId);
      } catch (e) {}

      var instance;
      try {
        instance = new SR();
      } catch (e) {
        holding = false;
        setRecording(false);
        scheduleLiveHide();
        notify('Voice input could not start. Type your message instead.', 'warn');
        return;
      }
      rec = instance;
      instance.continuous = true;
      instance.interimResults = true;
      instance.lang = (global.navigator && global.navigator.language) || 'en-US';
      instance.onresult = function (e) {
        if (rec !== instance) return;
        var fin = '';
        var interim = '';
        for (var i = 0; i < e.results.length; i++) {
          var txt = e.results[i][0].transcript;
          if (e.results[i].isFinal) fin += txt;
          else interim += txt;
        }
        var finalText = fin.trim();
        inputEl.value = [baseText, finalText, interim.trim()].filter(Boolean).join(' ');
        renderLive(finalText, interim.trim());
      };
      instance.onerror = function (e) {
        if (rec !== instance) return;
        if (e.error !== 'no-speech' && e.error !== 'aborted') {
          notify('Voice error: ' + e.error, 'warn');
        }
        stopRec();
      };
      instance.onend = function () {
        if (rec !== instance) return;
        // The recognizer ended while the pointer/key was still held (for example
        // a mobile engine stopping on silence): release the UI instead of leaving
        // the button stuck in its recording state.
        rec = null;
        if (holding) {
          holding = false;
          setRecording(false);
          scheduleLiveHide();
          inputEl.focus();
        }
      };
      try {
        instance.start();
      } catch (e) {
        if (rec === instance) stopRec();
      }
    }

    btn.addEventListener('pointerdown', startRec);
    btn.addEventListener('pointerup', stopRec);
    btn.addEventListener('pointercancel', stopRec);
    btn.addEventListener('lostpointercapture', stopRec);
    btn.addEventListener('contextmenu', function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
    });
    btn.addEventListener('keydown', function (ev) {
      if ((ev.key === ' ' || ev.key === 'Enter') && !ev.repeat) {
        if (ev.preventDefault) ev.preventDefault();
        startRec(ev);
      }
    });
    btn.addEventListener('keyup', function (ev) {
      if (ev.key === ' ' || ev.key === 'Enter') {
        if (ev.preventDefault) ev.preventDefault();
        stopRec();
      }
    });
    if (global.addEventListener) {
      // Pointer capture can be lost on older mobile browsers; a window-level
      // release and blur/page hide listeners keep a hold from getting stuck.
      global.addEventListener('pointerup', stopRec);
      global.addEventListener('pointercancel', stopRec);
      global.addEventListener('blur', function () { stopRec(false); });
      global.addEventListener('pagehide', function () { stopRec(false); });
    }
    if (global.document && global.document.addEventListener) {
      global.document.addEventListener('visibilitychange', function () {
        if (global.document.hidden) stopRec(false);
      });
    }
  }

  global.AgentRelayVoice = { bindHoldToRecordVoice: bindHoldToRecordVoice };
})(typeof window !== 'undefined' ? window : this);
