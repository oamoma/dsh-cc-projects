import pytest

from dsproj.store import Project, StoreError, VersionConflict, safe_join


def test_create_project_layout(project):
    assert (project.dir / "project.json").exists()
    assert project.memory.index().startswith("# Project memory index")
    assert project.files_dir.is_dir()
    assert project.coordinator.meta()["kind"] == "coordinator"
    assert project.config["instructions"] == "Reply in Chinese."


def test_duplicate_project_refused(tmp_path):
    Project.create("X", root=tmp_path)
    with pytest.raises(StoreError):
        Project.create("X", root=tmp_path)


def test_memory_versions(project):
    m = project.memory
    v1 = m.write("/topics/api.md", "---\nname: api\ndescription: API notes\n---\nhello", "new")
    with pytest.raises(VersionConflict):
        m.write("/topics/api.md", "x", "new")
    v2 = m.str_replace("/topics/api.md", "hello", "hi", v1)
    with pytest.raises(VersionConflict) as e:
        m.append("/topics/api.md", "more", v1)
    assert e.value.current == v2
    v3 = m.append("/topics/api.md", "more", v2)
    assert m.read("/topics/api.md")["version"] == v3
    assert m.read("/topics/api.md")["content"].endswith("hi\nmore")
    rows = m.list(preview=True)
    assert {"path": "/topics/api.md"}.items() <= rows[1].items()
    assert rows[1]["preview"] == "API notes"


def test_memory_path_confined(project):
    with pytest.raises(ValueError):
        project.memory.write("../../evil.md", "x", "new")
    with pytest.raises(StoreError):
        project.memory.write("/a.txt", "x", "new")
    with pytest.raises(StoreError):
        project.memory.delete("/MEMORY.md")


def test_safe_join(tmp_path):
    assert safe_join(tmp_path, "/a/b") == (tmp_path / "a/b").resolve()
    with pytest.raises(ValueError):
        safe_join(tmp_path, "../x")


def test_threads_and_inbox(project):
    t = project.create_thread("Fix login")
    assert t.state == "working"
    t.deliver("relay", "hello", sender="coordinator")
    assert t.has_pending()
    ev = t.take_pending()
    assert [e["text"] for e in ev] == ["hello"]
    assert not t.has_pending() and t.take_pending() == []
    t.update_meta(state="done")
    assert [s.id for s in project.threads("done")] == [t.id]
    assert project.threads("working") == []
    with pytest.raises(StoreError):
        project.get_thread("coordinator")
