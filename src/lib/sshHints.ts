import type { BuildFeatures } from "@/store/buildFeatures";

/** What to do about a failed connection to another machine, from what ssh
 * (or thel there) printed, or null when the message says it already. */
export function sshHint(error: string, features?: Partial<BuildFeatures>): string | null {
  const browserAccess = features?.browserAccess ?? true;
  const sshKeySetup = features?.sshKeySetup ?? true;
  const e = error.toLowerCase();
  const sharedConn = e.includes("ssh config's shared connection");
  if (e.includes("remote host identification has changed"))
    return "The other computer's host key changed since you last logged in. If you did not reinstall it, someone may be in between; check before you trust it.";
  if (
    sharedConn &&
    (e.includes("permission denied") || e.includes("agent refused operation") || e.includes("control socket connect"))
  )
    return "No shared connection to this computer is open. Make sure its ~/.ssh/config entry sets ControlMaster and ControlPath, log in once with ssh, then try again.";
  if (sharedConn && e.includes("no answer from thel there"))
    return "No answer over your shared SSH connection. If the network dropped, close it with `ssh -O exit <host>` and log in again, or check that the same thel build is installed there.";
  if (e.includes("agent refused operation") || /-sk\b|security key|confirm user presence/.test(e))
    return sshKeySetup
      ? "Your key needs a touch or a confirmation, which thel can't ask for. Press SSH setup to give thel a key of its own, or use your SSH config's shared connection."
      : "Your key needs a touch or a confirmation, which thel can't ask for. Press SSH setup to pick another key or check your SSH agent, or use your SSH config's shared connection.";
  if (e.includes("host key verification failed"))
    return sshKeySetup
      ? "ssh does not know this computer yet. Set up key in SSH setup asks you to trust it, or log in once with ssh."
      : "ssh does not know this computer yet. Log in once with ssh to trust its host key.";
  if (e.includes("permission denied"))
    return sshKeySetup
      ? "The other computer did not accept a key without a prompt. Press SSH setup to pick your key, give thel one, or use your SSH config's shared connection."
      : "The other computer did not accept a key without a prompt. Press SSH setup to pick your key or check your SSH agent, or use your SSH config's shared connection.";
  if (e.includes("could not resolve hostname"))
    return browserAccess
      ? "ssh can't find this host name. Check it, or pick the computer from your tailnet."
      : "ssh can't find this host name. Check the host name and your ~/.ssh/config.";
  if (e.includes("connection refused"))
    return "SSH logins are off on the other computer, or its SSH server listens on another port: set it in SSH setup. On a Mac: System Settings > General > Sharing > Remote Login.";
  if (/timed out|no route to host|network is unreachable/.test(e))
    return "The other computer can't be reached. Is it awake, and on the same network or tailnet?";
  if (/thel: (command )?not found|command not found: thel/.test(e))
    return "thel is not installed on the other computer, or not in ~/.local/bin, /opt/homebrew/bin, /usr/local/bin or /Applications.";
  if (e.includes("nothing came in over ssh"))
    return "ssh starts thel there through your login shell. Look in its startup files (~/.bashrc, ~/.zshenv, ~/.config/fish/config.fish) for a command that reads input, and run it only in an interactive shell.";
  if (e.includes("daemon did not answer"))
    return "thel's daemon on the other computer is stuck. Ending its `thel __daemon` process there lets the next connection start a fresh one, and ends the terminals it runs.";
  return null;
}
