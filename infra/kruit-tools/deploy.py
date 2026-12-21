"""Deploy: modal deploy -e test infra/kruit-tools/deploy.py

Secrets: the stage config (ANTHROPIC_API_KEY, SMTP_URL, EMAIL_FROM) and `kruit-tools`
(MCP_BEARER_TOKEN, FLAG_EMAIL_TO). Flags live on the `kruit-tools-flags` Volume.
"""

from pathlib import Path

import modal

HERE = Path(__file__).parent
flags = modal.Volume.from_name("kruit-tools-flags", create_if_missing=True)
image = (
    modal.Image.debian_slim(python_version="3.12")
    .pip_install_from_requirements(str(HERE / "requirements.txt"))
    .add_local_file(HERE / "server.py", "/root/server.py")
)
app = modal.App("kruit-tools", image=image)


@app.function(
    secrets=[modal.Secret.from_name("wekruit-recruiting-test-config"), modal.Secret.from_name("kruit-tools")],
    volumes={"/data": flags},
    # One container keeps the four-call Claude cap and the flag de-duplication global.
    max_containers=1,
    scaledown_window=300,
    timeout=120,
)
@modal.concurrent(max_inputs=64)
@modal.asgi_app()
def web():
    import server

    return server.build_app()
