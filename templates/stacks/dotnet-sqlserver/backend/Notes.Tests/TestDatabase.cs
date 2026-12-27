using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Notes.Api.Data;

namespace Notes.Tests;

/// <summary>
/// Builds the test database as yours and the grader's are built: the starting migrations, the seed,
/// then newer migrations (yours). Reneplane names the starting migrations in the seed's
/// reneplane-seed-after line; without that line, every migration runs first, then the seed.
/// </summary>
public static class TestDatabase
{
    private const string Mark = "reneplane-seed-after:";

    // Every table, foreign keys first, so the migrations can start again (the database itself stays)
    private const string DropTables = """
        DECLARE @sql nvarchar(max) = N'';
        SELECT @sql += N'ALTER TABLE ' + QUOTENAME(SCHEMA_NAME(schema_id)) + N'.' + QUOTENAME(OBJECT_NAME(parent_object_id)) + N' DROP CONSTRAINT ' + QUOTENAME(name) + N';'
        FROM sys.foreign_keys;
        SELECT @sql += N'DROP TABLE ' + QUOTENAME(SCHEMA_NAME(schema_id)) + N'.' + QUOTENAME(name) + N';'
        FROM sys.tables WHERE is_ms_shipped = 0;
        EXEC sp_executesql @sql;
        """;

    public static async Task RebuildAsync(NotesDb db)
    {
        var seed = await File.ReadAllTextAsync(FindRepoFile("db/seed.sqlserver.sql"));
        var starting = StartingMigrations(seed);
        var newer = starting is null ? [] : db.Database.GetMigrations().Except(starting).ToList();
        if (newer.Count == 0)
        {
            // Nothing runs after the seed: keeping the tables is quicker than building them again
            await db.Database.MigrateAsync();
            await db.Database.ExecuteSqlRawAsync("DELETE FROM notes;");
            await db.Database.ExecuteSqlRawAsync(seed);
            return;
        }
        await db.Database.ExecuteSqlRawAsync(DropTables);
        if (starting!.Count > 0) await db.GetService<IMigrator>().MigrateAsync(starting.Max(StringComparer.Ordinal));
        await db.Database.ExecuteSqlRawAsync(seed);
        await db.Database.MigrateAsync();
    }

    /// <summary>The migration ids the seed's header names; null when it has no such line</summary>
    private static List<string>? StartingMigrations(string seed) =>
        seed.Split('\n')
            .Select(line => line.Trim())
            .TakeWhile(line => line.Length == 0 || line.StartsWith("--"))
            .Select(line => line.TrimStart('-').Trim())
            .Where(line => line.StartsWith(Mark))
            .Select(line => line[Mark.Length..].Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries).Select(name => Path.GetFileNameWithoutExtension(name)).ToList())
            .FirstOrDefault();

    private static string FindRepoFile(string relative)
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, relative);
            if (File.Exists(candidate)) return candidate;
        }
        throw new FileNotFoundException(relative);
    }
}
