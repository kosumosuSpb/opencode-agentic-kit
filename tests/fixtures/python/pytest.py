"""Small public-hook test double; real framework tests use installed pytest."""

import os
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace


def hookimpl(**kwargs):
    return lambda function: function


def main(args, plugins=()):
    if os.environ.get('COVERAGE_FILE'):
        Path(os.environ['COVERAGE_FILE']).write_text('fresh')
    roots = [Path(arg) for arg in args if not arg.startswith('-') and Path(arg).exists()]
    files: set[Path] = set()
    for root in roots or [Path.cwd()]:
        files.update(root.rglob('test_*.py') if root.is_dir() else [root])
    tests = []
    for path in sorted(files):
        for name, function in runpy.run_path(str(path)).items():
            if name.startswith('test_') and callable(function):
                relative = os.path.relpath(path.resolve(), Path.cwd())
                tests.append(
                    (SimpleNamespace(nodeid=f'{relative}::{name}', path=path.resolve()), function)
                )
    for plugin in plugins:
        if hasattr(plugin, 'pytest_collection_finish'):
            plugin.pytest_collection_finish(SimpleNamespace(items=[item for item, _ in tests]))
    failed = False
    for item, function in tests:
        info = None
        try:
            function()
        except Exception as error:
            failed = True
            info = SimpleNamespace(type=type(error), value=error, tb=error.__traceback__)
        call = SimpleNamespace(when='call', excinfo=info)
        report = SimpleNamespace(
            outcome='failed' if info else 'passed', failed=bool(info), skipped=False
        )
        for plugin in plugins:
            if hasattr(plugin, 'pytest_runtest_makereport'):
                generator = plugin.pytest_runtest_makereport(item, call)
                next(generator)
                try:
                    generator.send(SimpleNamespace(get_result=lambda: report))
                except StopIteration:
                    pass
    return int(failed)


if __name__ == '__main__':
    if '--version' in sys.argv:
        print('pytest 1.0.0')
    else:
        raise SystemExit(main(sys.argv[1:]))
