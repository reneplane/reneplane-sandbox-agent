package com.notes;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.List;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.flywaydb.core.Flyway;
import org.flywaydb.core.api.MigrationVersion;
import org.springframework.core.io.FileSystemResource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;

/**
 * Builds the test database as yours and the grader's are built: the starting migrations, the seed,
 * then newer migrations (yours). Reneplane names the starting migrations in the seed's
 * reneplane-seed-after line; without that line, every migration runs first, then the seed.
 */
final class TestDatabase {
  private static final Path SEED = Path.of("../db/seed.mysql.sql");
  private static final String MARK = "reneplane-seed-after:";
  private static final Pattern VERSION = Pattern.compile("^V(.+?)__");

  private TestDatabase() {}

  static void rebuild(Flyway flyway, DataSource dataSource) {
    flyway.clean();
    Optional<List<String>> starting = startingMigrations();
    if (starting.isEmpty()) {
      flyway.migrate();
    } else {
      starting.get().stream()
          .map(VERSION::matcher)
          .filter(Matcher::find)
          .map(name -> MigrationVersion.fromVersion(name.group(1)))
          .max(MigrationVersion::compareTo)
          .ifPresent(last -> Flyway.configure().configuration(flyway.getConfiguration()).target(last).load().migrate());
    }
    new ResourceDatabasePopulator(new FileSystemResource(SEED)).execute(dataSource);
    flyway.migrate();
  }

  /** The files the seed's header names; empty when it has no such line */
  private static Optional<List<String>> startingMigrations() {
    try {
      return Files.readAllLines(SEED).stream()
          .map(String::strip)
          .takeWhile(line -> line.isEmpty() || line.startsWith("--"))
          .map(line -> line.replaceFirst("^--\\s*", ""))
          .filter(line -> line.startsWith(MARK))
          .findFirst()
          .map(line -> Arrays.stream(line.substring(MARK.length()).split(",")).map(String::strip).filter(name -> !name.isEmpty()).toList());
    } catch (IOException error) {
      throw new UncheckedIOException(error);
    }
  }
}
