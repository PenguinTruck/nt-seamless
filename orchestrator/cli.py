#!/usr/bin/env python3
"""`lsw bottle` CLI — unified Bottle Orchestrator command-line interface."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any, Optional

REPO_ROOT = Path(__file__).resolve().parent.parent
if str(REPO_ROOT / "ui") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "ui"))

import backend as bk  # noqa: E402
from .engine import (  # noqa: E402
    OrchestratorError,
    exec_app,
    get_bottle_status,
    list_bottles_status,
    stop_wine_runner,
    switch_runner,
)
from .manifest import LockBusyError  # noqa: E402


def _out(obj: Any, as_json: bool, text_fn: Any) -> None:
    if as_json:
        print(json.dumps(obj, ensure_ascii=False, indent=2))
    else:
        text_fn(obj)


def main(argv: Optional[list[str]] = None) -> int:
    p = argparse.ArgumentParser(prog="lsw bottle", description="NT-Seamless Bottle Orchestrator")
    sub = p.add_subparsers(dest="cmd", required=True)

    def _add_json(c: argparse.ArgumentParser) -> None:
        c.add_argument("--json", action="store_true", help="JSON output")

    c_ls = sub.add_parser("list", help="List all Bottles with runner and state")
    _add_json(c_ls)

    c_st = sub.add_parser("status", help="Show detailed status of one Bottle")
    c_st.add_argument("name")
    _add_json(c_st)

    c_run = sub.add_parser("runner", help="Inspect or switch a Bottle's runner (realnt <-> wine)")
    c_run.add_argument("name")
    c_run.add_argument("target", nargs="?", choices=["realnt", "wine"])
    c_run.add_argument("--no-sync", action="store_true", help="Skip RealNT <-> Wine registry sync")
    c_run.add_argument("--backend", choices=["auto", "ntfs3", "disk"], default="auto")
    _add_json(c_run)

    c_ex = sub.add_parser("exec", help="Run a Windows exe via the Bottle's active runner (RAIL or Wine)")
    c_ex.add_argument("name")
    c_ex.add_argument("exe")
    c_ex.add_argument("args", nargs="*")
    c_ex.add_argument("--runner", choices=["realnt", "wine"])
    c_ex.add_argument("--gpu", choices=["nvidia", "intel"])
    c_ex.add_argument("--wait", action="store_true")
    _add_json(c_ex)

    c_start = sub.add_parser("start", help="Start or wake a Bottle's RealNT VM")
    c_start.add_argument("name")
    c_start.add_argument("--gpu", choices=["nvidia", "intel"], default="nvidia")
    c_start.add_argument("--access", choices=["user", "admin", "system"], default="user")
    c_start.add_argument("--no-live-mount", action="store_true")
    _add_json(c_start)

    c_hib = sub.add_parser("hibernate", help="Hibernate a running RealNT Bottle")
    c_hib.add_argument("name")
    _add_json(c_hib)

    c_stop = sub.add_parser("stop", help="Shutdown (or --force power off) a Bottle")
    c_stop.add_argument("name")
    c_stop.add_argument("--force", action="store_true")
    _add_json(c_stop)

    c_wstop = sub.add_parser("wine-stop", help="Stop active Wine processes for a Bottle")
    c_wstop.add_argument("name")
    _add_json(c_wstop)

    args = p.parse_args(argv)
    log_fn = (lambda msg: print(f"[lsw bottle] {msg}", file=sys.stderr)) if not args.json else None

    try:
        if args.cmd == "list":
            items = list_bottles_status()

            def _fmt_ls(rows: list[dict[str, Any]]) -> None:
                if not rows:
                    print("(no bottles)")
                    return
                print(f"{'NAME':<14} {'RUNNER':<8} {'STATE':<16} {'MOUNT':<8} {'REG_SYNC':<9} {'IMAGE'}")
                for r in rows:
                    rs = "pending" if r["reg_pending"] else "-"
                    print(
                        f"{r['name']:<14} {r['runner']:<8} {r['orchestrator_state']:<16} "
                        f"{(r['mount_kind'] or '-'):<8} {rs:<9} {r['image']}"
                    )

            _out({"ok": True, "bottles": items} if args.json else items, args.json, _fmt_ls)
            return 0

        if args.cmd == "status":
            st = get_bottle_status(args.name)
            _out({"ok": True, **st}, args.json, lambda d: print(json.dumps(d, ensure_ascii=False, indent=2)))
            return 0

        if args.cmd == "runner":
            if not args.target:
                st = get_bottle_status(args.name)
                _out(
                    {"ok": True, "name": st["name"], "runner": st["runner"], "state": st["orchestrator_state"]},
                    args.json,
                    lambda d: print(f"{d['name']}: runner={d['runner']} state={d['state']}"),
                )
                return 0
            res = switch_runner(
                args.name,
                args.target,
                sync_registry=not args.no_sync,
                backend=args.backend,
                log=log_fn,
            )
            _out(res, args.json, lambda d: print(f"{d['name']} -> runner={d['runner']}"))
            return 0

        if args.cmd == "exec":
            res = exec_app(
                args.name,
                args.exe,
                " ".join(args.args),
                runner=args.runner,
                gpu=args.gpu,
                wait=args.wait,
                log=log_fn,
            )
            _out(res, args.json, lambda d: print(f"launched via {d['runner']} (pid={d.get('pid', '-')})"))
            return 0

        if args.cmd == "start":
            bk.start_bottle(
                args.name,
                gpu=args.gpu,
                access_mode=args.access,
                auto_mount_live=not args.no_live_mount,
                log=log_fn,
            )
            _out({"ok": True, "name": args.name, "action": "start"}, args.json, lambda _: print(f"started {args.name}"))
            return 0

        if args.cmd == "hibernate":
            bk.hibernate_bottle(args.name, log=log_fn)
            _out({"ok": True, "name": args.name, "action": "hibernate"}, args.json, lambda _: print(f"hibernated {args.name}"))
            return 0

        if args.cmd == "stop":
            bk.shutdown_bottle(args.name, force=args.force, log=log_fn)
            _out({"ok": True, "name": args.name, "action": "stop"}, args.json, lambda _: print(f"stopped {args.name}"))
            return 0

        if args.cmd == "wine-stop":
            res = stop_wine_runner(args.name, log=log_fn)
            _out(res, args.json, lambda d: print(f"wine stopped={d['ok']} ({d['name']})"))
            return 0

    except (OrchestratorError, LockBusyError, bk.BackendError) as e:
        if args.json:
            print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
        else:
            print(f"lsw bottle: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
