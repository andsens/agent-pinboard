import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { type PinboardSettings, pinboardSettings } from "../shared/contracts";

/** The plugin settings: how the core runs, and the paseo CLI for the board label. */
export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(pinboardSettings);
  const [draft, setDraft] = useState<Partial<PinboardSettings>>({});

  const values = settings.status === "ready" ? settings.values : null;
  const save = useCallback(async () => {
    if (settings.status !== "ready") return;
    if (await settings.save({ ...settings.values, ...draft }, settings.revision)) setDraft({});
  }, [settings, draft]);

  if (settings.status !== "ready" || !values) {
    const message = settings.status === "loading" ? "Loading…" : settings.status === "ready" ? "" : settings.error;
    return <Text style={{ color: theme.colors.foregroundMuted }}>{message}</Text>;
  }

  const input = (key: keyof PinboardSettings, label: string, hint: string, placeholder?: string) => (
    <SettingsInput
      label={label}
      hint={hint}
      initialValue={values[key]}
      placeholder={placeholder}
      onChangeText={(value) => setDraft((d) => ({ ...d, [key]: value }))}
    />
  );

  return (
    <View style={{ gap: 24 }}>
      <SettingsSection title="Core">
        <SettingsCard>
          {input(
            "binary",
            "Binary",
            "The agent-pinboard binary the daemon starts: a path, or a name on its PATH. Empty: the core of the Nix package, or for a Git install the core of its release, downloaded.",
          )}
          {input(
            "state",
            "State directory",
            "Where the core keeps the boards (--state). Empty: $XDG_STATE_HOME/agent-pinboard.",
          )}
          {input(
            "port",
            "Port",
            "The port the core listens on, on 127.0.0.1. Agents keep the MCP address across restarts of the core while it stays the same. Empty: 48790, shared by agent-pinboard and agent-pinboard-dev. 0: a free port, new on every start.",
            "48790",
          )}
          {input(
            "listen",
            "Extra addresses",
            "More addresses the core listens on besides 127.0.0.1, such as the address of a sandbox that a browser on the host reaches: hosts, which get the port above, or host:port, separated by spaces or commas. Empty: only 127.0.0.1, which keeps a core outside a sandbox closed to the network.",
            "169.254.1.2",
          )}
          {input(
            "publicUrl",
            "Public URL",
            "The address of the core in what you open: board links from agents, Open in browser and free-form pins. Agents keep the 127.0.0.1 MCP address. Empty: the 127.0.0.1 address.",
            "http://169.254.1.2:48790/",
          )}
          {input(
            "coreUrl",
            "Core URL",
            "A core that runs elsewhere, such as agent-pinboard serve --dev web, to use instead of starting one: its view, API and MCP server. Agents get the new MCP address when they next open. Empty: start the binary.",
            "http://127.0.0.1:8740/",
          )}
          {input(
            "checkout",
            "Checkout",
            "Dev plugin only (installed from a checkout): the agent-pinboard checkout to run the core from with serve --dev web. Empty: the checkout the plugin was installed from.",
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="Board label">
        <SettingsCard>
          {input(
            "paseoCli",
            "Paseo CLI",
            "The paseo command the plugin runs to set the agent-pinboard.board label on the owner of each board. Empty: the CLI of the Paseo app the daemon runs from, else paseo on the PATH of the daemon.",
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsCard>
        <SettingsAction
          label="Save changes"
          hint="Saves the settings of both sections."
          error={settings.saveError}
          actionLabel={settings.saving ? "Saving…" : "Save"}
          disabled={settings.saving || Object.keys(draft).length === 0}
          onPress={() => void save()}
        />
      </SettingsCard>
    </View>
  );
}
