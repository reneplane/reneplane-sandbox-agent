"""Builds a database the way the learner's computer and the grader do: the starting code's
migrations, then db/seed.sql, then any newer migration (yours).

Which migrations are the starting code's is written by Reneplane into seed.sql's first lines
("-- reneplane-seed-after: 0001_create_notes.py"), because only it knows: a ticket's fix adds
migrations that a learner writes again. Without that line (an older seed), every migration runs
first, then the seed.

The visible tests call build() before each test (conftest.py). To prepare the database at
DATABASE_URL the same way (e.g. in a Docker setup):

    uv run python -m tests.database

An empty database gets everything; one built before gets only newer migrations, as a learner's
database does when they add one.
"""

import os
from pathlib import Path

from alembic import command
from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import Engine, create_engine, inspect

BACKEND = Path(__file__).resolve().parents[1]
SEED_FILE = BACKEND.parent / "db" / "seed.sql"
MARK = "reneplane-seed-after:"


def starting_migrations(seed: str) -> list[str] | None:
    """The migration files named in the seed's header, or None when it has no such line."""
    for line in seed.splitlines():
        text = line.strip()
        if not text:
            continue
        if not text.startswith("--"):
            return None
        body = text[2:].strip()
        if body.startswith(MARK):
            return [name.strip() for name in body[len(MARK):].split(",") if name.strip()]
    return None


def alembic_config(url: str) -> Config:
    config = Config(str(BACKEND / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url.replace("%", "%%"))
    config.attributes["configure_logging"] = False
    return config


def seed_point(config: Config, names: list[str]) -> str | None:
    """The newest revision whose file is one of the starting migrations (None: the seed goes first)."""
    starting = set(names)
    # Newest first, so the first match is the last starting migration
    for revision in ScriptDirectory.from_config(config).walk_revisions():
        if revision.path and Path(revision.path).name in starting:
            return revision.revision
    return None


def build(url: str, engine: Engine) -> None:
    """Migrate and seed an empty database at `url` (`engine` connects to the same one)."""
    seed = SEED_FILE.read_text(encoding="utf-8")
    config = alembic_config(url)
    names = starting_migrations(seed)
    if names is None:
        command.upgrade(config, "head")
        with engine.begin() as conn:
            conn.exec_driver_sql(seed)
        return
    point = seed_point(config, names)
    if point:
        command.upgrade(config, point)
    with engine.begin() as conn:
        conn.exec_driver_sql(seed)
    command.upgrade(config, "head")


if __name__ == "__main__":
    url = os.environ["DATABASE_URL"]
    engine = create_engine(url)
    try:
        if inspect(engine).has_table("alembic_version"):
            command.upgrade(alembic_config(url), "head")
            print("Database already built: applied any newer migration, kept its data")
        else:
            build(url, engine)
            names = starting_migrations(SEED_FILE.read_text(encoding="utf-8"))
            where = "every migration" if names is None else ", ".join(names) or "no migration (it came first)"
            print(f"Database ready: {SEED_FILE.name} loaded after {where}, then the rest")
    finally:
        engine.dispose()
