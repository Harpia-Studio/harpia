import { T } from "gt-react";
import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `harpia`, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallHarpiaCommands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">macOS, Linux</p>
      <CommandBlock command="git clone https://github.com/Harpia-Studio/harpia.git && cd harpia && vp i" />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">harpia</code> on PATH.
        </T>
      </p>
    </div>
  );
}
