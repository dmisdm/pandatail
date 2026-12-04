use zed_extension_api as zed;

struct PandatailExtension;

impl zed::Extension for PandatailExtension {
    fn new() -> Self {
        Self
    }

    fn language_server_command(
        &mut self,
        _language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> zed::Result<zed::Command> {
        let command = worktree.which("pandatail").ok_or_else(|| {
            "pandatail not found on PATH; set lsp.pandatail-language-server.binary to use a local build."
                .to_string()
        })?;
        Ok(zed::Command::new(command).args(["lsp", "--stdio"]))
    }
}

zed::register_extension!(PandatailExtension);
