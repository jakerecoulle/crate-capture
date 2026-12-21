// F10: Samplette content script. Top frame of samplette.io (and subdomains) only; YouTube iframes are not
// touched (wave 2 ruling). Read-only: it observes the DOM and reports track changes to the background
// (F3's generic `timeline` handler), which stamps them with the ring frame. It never clicks, opens the
// Metadata dialog, fetches, or navigates (charter ToS decision).
import { scrape, TrackWatcher, type Observations } from '../lib/scrape';
import { makeSender } from '../lib/timeline-send';

const FLAG = '__crateCaptureSamplette';
const OBS_KEY = 'samplette:observations';

export default defineContentScript({
  matches: ['*://samplette.io/*', '*://*.samplette.io/*'],
  allFrames: false,
  runAt: 'document_idle',
  main() {
    const w = window as unknown as Record<string, unknown>;
    if (w[FLAG]) return; // injected twice (extension reload): one observer per page (T13)
    w[FLAG] = true;

    let orphaned = false;
    const stop = () => {
      orphaned = true;
      watcher.cancel();
      observer.disconnect();
    };

    // R09 + review B4: sendMessage wakes the service worker; one retry that keeps the original seq, so the
    // background drops it if a newer message already landed. An invalidated context (extension reloaded)
    // means this script is orphaned: it stops and says so (review S4; the user-facing warning is an F3/F9 follow-up).
    const send = makeSender({
      transport: (m) => chrome.runtime.sendMessage(m),
      onOrphaned: (e) => {
        console.warn('[crate-capture] extension reloaded: Samplette metadata stopped for this tab; reload the page', String(e));
        stop();
      },
    });

    function saveObservations(o: Observations) {
      try {
        void chrome.storage.local.set({ [OBS_KEY]: { ...o, page: location.origin } }).catch(() => {});
      } catch {
        /* orphaned */
      }
    }

    const watcher = new TrackWatcher({ send: (m) => void send(m), onObservation: saveObservations });
    const snapshot = () => scrape(document, location.href);
    const poke = () => {
      try {
        watcher.poke(snapshot);
      } catch (e) {
        console.warn('[crate-capture] scraper error', String(e));
      }
    };
    const observer = new MutationObserver(poke);
    const observe = () =>
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['src', 'href', 'open', 'role'],
      });

    observe();
    poke(); // initial track (T02)
    addEventListener('popstate', poke);
    addEventListener('pagehide', () => {
      watcher.leave(location.href); // R12: replaces the block with an empty one before the page goes
      observer.disconnect();
    });
    addEventListener('pageshow', (e) => {
      if (!(e as PageTransitionEvent).persisted || orphaned) return; // bfcache restore: watch again
      observe();
      poke();
    });
  },
});
