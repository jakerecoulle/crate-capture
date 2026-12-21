"""``crate-capture`` command line: ``serve`` (F6), ``fetch-models`` (F4), ``doctor``/``reindex`` (F15)."""

from __future__ import annotations

import argparse
import sys

from .config import ConfigError, load_config


def _serve(args: argparse.Namespace) -> int:
    import uvicorn

    from .app import create_app
    from .logging import setup_logging

    try:
        cfg = load_config()
    except ConfigError as e:
        print(f"crate-capture: {e}", file=sys.stderr)
        return 2
    setup_logging(cfg.log_dir)
    app = create_app(cfg)
    ctx = app.state.ctx

    class _Server(uvicorn.Server):
        def handle_exit(self, sig, frame):  # noqa: ANN001, ANN202
            # F6b: parked long-polls answer an empty batch now instead of being cancelled (500) after the
            # graceful-shutdown timeout. handle_exit is uvicorn.Server API, checked against uvicorn 0.58.
            ctx.begin_shutdown()
            super().handle_exit(sig, frame)

    # Bound to 127.0.0.1 only (spec §2); there is no option to change the host.
    _Server(
        uvicorn.Config(
            app,
            host=cfg.host,
            port=cfg.port,
            log_level="warning",
            access_log=False,
            timeout_graceful_shutdown=5,
        )
    ).run()
    return 0


def _fetch_models(args: argparse.Namespace) -> int:
    from .estimators.fetch import ensure_model, load_manifest

    for name, spec in load_manifest().items():
        path = ensure_model(spec)
        print(f"{name}: {path}")
    return 0


def _not_yet(feature: str):  # noqa: ANN202
    def run(args: argparse.Namespace) -> int:
        print(f"crate-capture {args.command}: not implemented yet ({feature})", file=sys.stderr)
        return 2

    return run


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="crate-capture")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("serve", help="run the local service on 127.0.0.1").set_defaults(fn=_serve)
    sub.add_parser("fetch-models", help="download and verify model checkpoints").set_defaults(
        fn=_fetch_models
    )
    sub.add_parser("doctor", help="health checks (F15)").set_defaults(fn=_not_yet("F15"))
    sub.add_parser("reindex", help="rebuild the DB from the library (later)").set_defaults(
        fn=_not_yet("later")
    )
    args = p.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
