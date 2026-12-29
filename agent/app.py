"""Entrypoint do agente: Bedrock AgentCore Runtime ou servidor local.

Local:  DOCE_MEL_API_URL=https://d21cxgfoy5dj1f.cloudfront.net python3 app.py
AgentCore: o runtime importa este módulo e chama o entrypoint registrado.
"""
from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

from strands_agent import invoke

try:
    from bedrock_agentcore.runtime import BedrockAgentCoreApp

    app = BedrockAgentCoreApp()

    @app.entrypoint
    def agent_entrypoint(payload: dict) -> dict:
        return invoke(payload)

except ImportError:  # ambiente local/CI sem o SDK do AgentCore
    app = None


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self):  # noqa: N802 - API da stdlib
        length = int(self.headers.get("Content-Length") or 0)
        payload = json.loads(self.rfile.read(length) or b"{}")
        if not payload.get("token"):
            auth = self.headers.get("Authorization", "")
            payload["token"] = auth.removeprefix("Bearer ").strip() or None
        body = json.dumps(invoke(payload), ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):  # silencia logs (nunca logar token)
        pass


if __name__ == "__main__":
    if app is not None and os.environ.get("AGENTCORE_RUNTIME"):
        app.run()
    else:
        port = int(os.environ.get("PORT", "8080"))
        print(f"Agente Doce Mel local em http://localhost:{port} (POST /)")
        HTTPServer(("0.0.0.0", port), _Handler).serve_forever()
