import type { AgentSendPromptRequest } from '../../src/shared/agentProtocol';

const destructivePatterns = [
  /\b(?:format|diskpart|bcdedit|mkfs(?:\.[a-z0-9]+)?|shutdown|restart-computer|stop-computer|clear-disk|format-volume|remove-partition)(?:\.exe)?\b/i,
  /\bdd\b[^\r\n]*\bof\s*=\s*\/dev\//i,
  /\b(?:sc(?:\.exe)?(?:\s+\\\\[^\s]+)?\s+delete|reg(?:\.exe)?\s+delete\s+(?:hklm|hkey_local_machine)|net(?:1|\.exe)?\s+(?:user|localgroup)|netsh(?:\.exe)?\s+advfirewall)\b/i,
  /\b(?:remove-localuser|disable-localuser|new-localuser|set-localuser|remove-service|(?:disable|remove|set|new)-netfirewall(?:rule|profile))\b/i,
  // PowerShell accepts abbreviated switches in either order. Don't try to resolve the
  // target: relative paths, wildcards and variables can also resolve to system paths.
  /(?:^|[^\w-])(?:remove-item|ri|rm|del|erase|rd|rmdir)(?=\s)[^\r\n]*?\s-(?:r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?|f(?:o(?:r(?:c(?:e)?)?)?)?)(?=$|[\s:;,|&])/i,
  // POSIX rm flags and cmd.exe recursive/quiet removal switches.
  /(?:^|[^\w-])(?:rm|rmdir|rd|del|erase)(?:\.exe)?(?=\s)\b[^\r\n]*?\s(?:--recursive\b|--force\b|-[a-z]*[rf][a-z]*\b|\/(?:s|q)\b)/i,
];

const gitReadOptions = {
  status: /^(?:--(?:short|porcelain(?:=v[12])?|branch|untracked-files(?:=(?:no|normal|all))?)|-[sbu]|-u(?:no|normal|all))$/,
  diff: /^--(?:stat|name-only|name-status|no-ext-diff|no-textconv|cached|staged)$/,
  log: /^(?:--(?:oneline|stat|name-only|name-status|no-ext-diff|no-textconv)|-[0-9]+)$/,
  show: /^--(?:oneline|stat|name-only|name-status|no-ext-diff|no-textconv)$/,
};

export function checkDangerousCommand(cmd: string): boolean {
  if (isReadOnlyShellCommand(cmd)) return false;
  const normalized = cmd.replace(/\\\r?\n/g, '').replace(/[`^"']/g, '').replace(/[\u2013\u2014\u2015]/g, '-');
  return destructivePatterns.some((pattern) => pattern.test(normalized));
}

/** Deliberately accept only a single simple command, not general shell syntax. */
export function isReadOnlyShellCommand(cmd: string): boolean {
  if (!cmd.trim() || /[\r\n\x00-\x1f;&|<>`$()%!{}^@]/.test(cmd)) return false;
  // Do not interpret escapes or quotes as the shell would. Reject ambiguous tokenization.
  if (/\\[\s"'\\]|["']-/.test(cmd)) return false;
  const trimmed = cmd.trim();
  const matches = [...trimmed.matchAll(/(?:^| +)("[^"]*"|'[^']*'|[^\s"']+)(?= |$)/g)];
  if (!matches.length || matches.map(([token]) => token).join('') !== trimmed) return false;
  const tokens = matches.map(([, token]) => token);
  const [program, ...args] = tokens;
  if (program === 'git') {
    const [subcommand, ...rest] = args[0] === '--no-pager' ? args.slice(1) : args;
    if (subcommand !== 'status' && subcommand !== 'diff' && subcommand !== 'log' && subcommand !== 'show') return false;
    const endOfOptions = rest.indexOf('--');
    const beforeSeparator = endOfOptions < 0 ? rest : rest.slice(0, endOfOptions);
    // Shell globbing and escaping can turn a positional-looking token into a Git option.
    if (beforeSeparator.some((arg) => !/^["']/.test(arg) && /[\\*?\[]/.test(arg))) return false;
    const options = beforeSeparator.filter((arg) => arg.startsWith('-'));
    if (!options.every((option) => gitReadOptions[subcommand].test(option))) return false;
    // Even without --ext-diff/--textconv, repository configuration can select these helpers.
    const rendersDiff = subcommand === 'diff' || subcommand === 'show' ||
      (subcommand === 'log' && options.some((option) => /^--(?:stat|name-only|name-status)$/.test(option)));
    return !rendersDiff || (options.includes('--no-ext-diff') && options.includes('--no-textconv'));
  }
  if (program.toLowerCase() === 'rg') {
    return !tokens.slice(1).some((arg) => /^--(?:pre(?:=|$)|pre-glob|hostname-bin)|^-[^-].*z|^-z/i.test(arg));
  }
  return /^(?:select-string|get-content|get-childitem|dir|ls|cat|head|tail|findstr)$/i.test(program) &&
    !tokens.slice(1).some((arg) => /^-(?:outvariable|pipelinevariable|errorvariable|warningvariable|informationvariable|ov|pv|ev|wv|iv)(?:$|:)/i.test(arg));
}

export function shellCommandText(command: unknown): string {
  if (typeof command === 'string') return command;
  if (!Array.isArray(command) || !command.every((arg) => typeof arg === 'string')) return '';
  const [executable, ...args] = command;
  const launchFlags = args.slice(0, -1).join(' ');
  const shell = executable?.split(/[\\/]/).at(-1) ?? '';
  // The legacy RPC sometimes supplies the shell executable and its script separately.
  if ((/^(?:ba)?sh(?:\.exe)?$/i.test(shell) && /^-(?:l)?c$/.test(launchFlags)) ||
      (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(shell) &&
        /^(?:-(?:NoProfile|NoLogo|NonInteractive) )*-Command$/i.test(launchFlags)) ||
      (/^cmd(?:\.exe)?$/i.test(shell) && /^(?:\/[ds] )*\/c$/i.test(launchFlags))) {
    return args.at(-1) ?? '';
  }
  return command.join(' ');
}

export function crewSkillPrompt(skills: AgentSendPromptRequest['crewSkills']): string | undefined {
  return skills?.length ? ['Available crew skills (read SKILL.md before using):',
    ...skills.map(({ name, path, description }) => `- ${name}: ${path}${description ? ` — ${description}` : ''}`)].join('\n') : undefined;
}
