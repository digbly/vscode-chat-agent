/**
 * Compact collapsible to-do panel shown above the composer while the agent
 * tracks a task list with `todo_write`.
 */

import { useId, useState } from "react";

import { t } from "../../i18n";
import type { TodoItem } from "../../shared/types";
import { todoStatusLabel } from "../labels";
import { CheckIcon, ChevronRightIcon, Spinner } from "./icons";

export interface TodosPanelProps {
  todos: TodoItem[];
  locale: string;
}

export function TodosPanel({ todos, locale }: TodosPanelProps) {
  const bodyId = useId();
  const [open, setOpen] = useState(true);
  const completed = todos.filter((todo) => todo.status === "completed").length;

  return (
    <section className="todos-panel" aria-label={t(locale, "To-do list")}>
      <button
        type="button"
        className="todos-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-controls={bodyId}
      >
        <span className="todos-icon" aria-hidden="true">
          <CheckIcon size={14} />
        </span>
        <span className="todos-title">{t(locale, "To-do list")}</span>
        <span className="todos-count">
          {completed}/{todos.length}
        </span>
        <ChevronRightIcon
          size={13}
          className={open ? "todos-chevron is-open" : "todos-chevron"}
        />
      </button>
      <ul id={bodyId} className="todos-list" hidden={!open}>
        {todos.map((todo, index) => (
          <li key={`${index}-${todo.content}`} className={`todo-item is-${todo.status}`}>
            <span className="todo-status" aria-hidden="true">
              {todo.status === "completed" ? (
                <CheckIcon size={12} />
              ) : todo.status === "in_progress" ? (
                <Spinner size={12} />
              ) : (
                <span className="todo-dot" />
              )}
            </span>
            <span className="sr-only">{todoStatusLabel(locale, todo.status)}</span>
            <span className="todo-text">{todo.content}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
