"""Crate Capture as a Live control surface (#181 spike). Live calls create_instance() when the user picks
"CrateCapture" as a Control Surface in Settings > Link, Tempo & MIDI. See docs/control-surface.md."""


def create_instance(c_instance):
    from .surface import CrateCaptureSurface
    return CrateCaptureSurface(c_instance)
