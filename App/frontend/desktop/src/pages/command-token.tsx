import { createContext, useContext } from "react";
import {
  EMPTY_COMMAND_TOKEN_CATALOG,
  splitCommandTokens,
  type CommandTokenCatalog,
  type CommandTokenInfo
} from "./agent-command-palette.js";
import "./command-token.css";

/** The skills and plugin commands the conversation can name; empty until the agent lists them. */
export const CommandTokenCatalogContext = createContext<CommandTokenCatalog>(EMPTY_COMMAND_TOKEN_CATALOG);

/** A called skill or plugin command, as it reads in a message: its icon and name. */
export function CommandToken(props: { info: CommandTokenInfo }) {
  const Icon = props.info.icon;
  return (
    <span className="command-token" data-command={props.info.command}>
      <Icon size={14} strokeWidth={2} aria-hidden="true" className="command-token__icon" />
      {props.info.title}
    </span>
  );
}

/**
 * Message text with every skill it called shown by name.
 *
 * The agent still receives `$name`; only the display changes, and a name the
 * catalog does not know is left as typed.
 */
export function CommandTokenText(props: { text: string }) {
  const catalog = useContext(CommandTokenCatalogContext);
  if (!catalog.bySkill.size && !catalog.byCommand.size) return <>{props.text}</>;
  const segments = splitCommandTokens(props.text, catalog);
  return (
    <>
      {segments.map((segment, index) => segment.kind === "token"
        ? <CommandToken key={index} info={segment.info} />
        : <span key={index}>{segment.text}</span>)}
    </>
  );
}
