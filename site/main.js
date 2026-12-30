// Demo slot: until assets/demo.webm / demo.mp4 exist, show the poster as a still and hide the video controls,
// so the page looks finished without the video. No network requests leave this site.
(() => {
  const video = document.getElementById('demo');
  if (!video) return;
  const sources = video.querySelectorAll('source');
  const last = sources[sources.length - 1];
  const asStill = () => {
    video.removeAttribute('controls');
    video.setAttribute('preload', 'none');
    video.classList.add('still');
    video.setAttribute('aria-label', 'Illustration: a Chrome tab recording, and the clip landing as a new track at the playhead in Ableton Live');
  };
  // The error event fires on the last <source> when no source could be loaded.
  if (last) last.addEventListener('error', asStill);
  if (video.networkState === HTMLMediaElement.NETWORK_NO_SOURCE) asStill();
})();
