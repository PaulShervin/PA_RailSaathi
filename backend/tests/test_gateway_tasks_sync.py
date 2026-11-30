"""The AI gateway ships a generated copy of RailSaathi's LLM prompts and schemas. Fail when it is stale."""

import importlib.util
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "export_gateway_tasks.py"


def _exporter():
    spec = importlib.util.spec_from_file_location("export_gateway_tasks", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_gateway_task_copy_is_current():
    exporter = _exporter()
    assert exporter.OUTPUT.exists(), "run: cd backend && uv run python scripts/export_gateway_tasks.py"
    assert exporter.OUTPUT.read_text(encoding="utf-8") == exporter.render(), (
        "railsaathi-gateway task definitions are stale: run "
        "`cd backend && uv run python scripts/export_gateway_tasks.py` and redeploy the gateway")
