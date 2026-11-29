import { WorkflowError } from "../core/errors.ts";
import type { TaskRecord, TaskRepository } from "../core/tasks.ts";
import type { SqliteDatabase } from "./sqlite-database.ts";

interface SqlTask {
  id: string;
  createdAt: string;
  completedAt: string | null;
}

export class SqliteTaskRepository implements TaskRepository {
  readonly database: SqliteDatabase;

  constructor(database: SqliteDatabase) {
    this.database = database;
  }

  list(): TaskRecord[] {
    return this.database
      .query<SqlTask, []>(`SELECT id, created_at AS createdAt, completed_at AS completedAt FROM tasks ORDER BY id`)
      .all()
      .map((row) => ({ ...row }));
  }

  active(): TaskRecord | undefined {
    const row = this.database
      .query<SqlTask, []>(`SELECT tasks.id, tasks.created_at AS createdAt, tasks.completed_at AS completedAt
        FROM active_task JOIN tasks ON tasks.id = active_task.task_id WHERE active_task.singleton = 1`)
      .get();
    return row === null ? undefined : { ...row };
  }

  createAndActivate(task: TaskRecord): void {
    this.database.transaction(() => {
      if (this.byId(task.id) !== undefined) {
        throw new WorkflowError("TASK_EXISTS", `Task already exists: ${task.id}`, { taskId: task.id });
      }
      this.database.execute(
        "INSERT INTO tasks(id, created_at, completed_at) VALUES (?, ?, ?)",
        task.id,
        task.createdAt,
        task.completedAt,
      );
      this.#activate(task.id);
    });
  }

  activate(id: string): TaskRecord {
    return this.database.transaction(() => {
      const task = this.byId(id);
      if (task === undefined) throw new WorkflowError("UNKNOWN_TASK", `Unknown task: ${id}`, { taskId: id });
      this.#activate(id);
      return task;
    });
  }

  byId(id: string): TaskRecord | undefined {
    const row = this.database
      .query<SqlTask, [string]>(
        "SELECT id, created_at AS createdAt, completed_at AS completedAt FROM tasks WHERE id = ?",
      )
      .get(id);
    return row === null ? undefined : { ...row };
  }

  activeOpen(): TaskRecord | undefined {
    const task = this.active();
    return task?.completedAt === null ? task : undefined;
  }

  #activate(id: string): void {
    this.database.execute(
      `INSERT INTO active_task(singleton, task_id) VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET task_id = excluded.task_id`,
      id,
    );
  }
}
