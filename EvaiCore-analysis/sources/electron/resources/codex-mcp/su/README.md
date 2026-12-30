# SketchUp Live MCP

This package controls the active SketchUp session through a local Ruby bridge.

The manual SketchUp extension installer is included at `plugin/su_mcp.rbz`.
In SketchUp, open Extension Manager, choose Install Extension, select this RBZ,
and restart SketchUp.

The MCP server automatically detects installed SketchUp versions and copies the
bridge extension into their standard Windows Plugins directory. After the first
deployment, restart SketchUp once so it loads the extension. Later starts are
automatic.

Requirements:

- Windows
- SketchUp installed
- This package placed under the application's `resources/codex-mcp` directory
