"""Tests run against their own database (TEST_DATABASE_URL), rebuilt before every test the way
the learner's computer and the grader build theirs: the starting code's migrations, then
db/seed.sql, then any newer migration (yours) on top of that data (tests/database.py). They never
touch the data you see in the preview."""

import os

import pytest

TEST_URL = os.environ.get("TEST_DATABASE_URL") or os.environ["DATABASE_URL"]
os.environ["DATABASE_URL"] = TEST_URL  # before the app creates its engine

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import text  # noqa: E402

from app.db import engine  # noqa: E402
from app.main import app  # noqa: E402
from tests.database import build  # noqa: E402


@pytest.fixture(autouse=True)
def fresh_database():
    engine.dispose()
    with engine.begin() as conn:
        conn.execute(text("DROP SCHEMA public CASCADE; CREATE SCHEMA public;"))
    build(TEST_URL, engine)
    yield


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def db():
    with engine.begin() as conn:
        yield conn
