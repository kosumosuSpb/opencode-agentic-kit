"""Framework observation only; workflow validation belongs to TypeScript."""

import inspect
import json
import os
import sys
import unittest
from pathlib import Path


def exception(error):
    kind, value, _ = error
    return {
        'type': f'{kind.__module__}.{kind.__qualname__}',
        'message': str(value),
        'assertion': issubclass(kind, AssertionError),
    }


def frame_phase(frame):
    owner = sys.modules.get(frame.f_globals.get('__name__'))
    if owner in (unittest.case, sys.modules.get('unittest.async_case')) and owner is not None:
        if frame.f_globals is vars(owner):
            return UNITTEST_PHASES.get(frame.f_code.co_name)
    return None


def unittest_phase(error, subtest=None):
    trace = error[2]
    while trace is not None:
        when = frame_phase(trace.tb_frame)
        if when is not None:
            return when
        trace = trace.tb_next
    if subtest is not None:
        # addSubTest is called before the unittest method wrapper unwinds.
        frame = inspect.currentframe()
        while frame is not None:
            when = frame_phase(frame)
            if when is not None:
                return when
            frame = frame.f_back
    return None


UNITTEST_PHASES = {
    '_callSetUp': 'setup',
    '_callTestMethod': 'call',
    '_callTearDown': 'teardown',
    '_callCleanup': 'teardown',
    'doCleanups': 'teardown',
}


def pytest_phase(item, when, error):
    # pytest runs unittest's entire TestCase protocol inside its call phase.
    cls = getattr(item, 'cls', None)
    if when == 'call' and isinstance(cls, type) and issubclass(cls, unittest.TestCase):
        return unittest_phase(error)
    return when


def event(when, outcome, error=None, subtest=None):
    return {'phase': when, 'outcome': outcome, 'exception': error, 'subtestId': subtest}


class Report:
    def __init__(self, framework, run_id):
        self.data = {
            'version': 1,
            'runId': run_id,
            'framework': framework,
            'collected': [],
            'tests': [],
            'errors': [],
            'completed': False,
            'exitCode': None,
        }

    def error(self, when, error):
        self.data['errors'].append({'phase': when, **exception(error)})


class PytestObserver:
    def __init__(self, report):
        self.report = report
        self.items = {}
        self.collection_errors = {}

    def pytest_collection_finish(self, session):
        self.report.data['collected'] = [
            {'id': item.nodeid, 'file': str(Path(item.path).absolute())} for item in session.items
        ]

    def pytest_exception_interact(self, node, call, report):
        if call.when == 'collect' and call.excinfo is not None:
            info = call.excinfo
            self.collection_errors[report.nodeid] = exception((info.type, info.value, info.tb))

    def pytest_collectreport(self, report):
        if report.failed:
            error = self.collection_errors.get(
                report.nodeid,
                {
                    'type': 'pytest.CollectionError',
                    'message': str(report.longrepr),
                    'assertion': False,
                },
            )
            self.report.data['errors'].append({'phase': 'collection', **error})

    def pytest_internalerror(self, excrepr, excinfo):
        self.report.error('runner', (excinfo.type, excinfo.value, excinfo.tb))

    def record(self, item, call, result):
        row = self.items.get(item.nodeid)
        if row is None:
            row = {
                'id': item.nodeid,
                'file': str(Path(item.path).absolute()),
                'status': 'passed',
                'events': [],
            }
            self.items[item.nodeid] = row
            self.report.data['tests'].append(row)
        error = None
        when = call.when
        if call.excinfo is not None:
            error_tuple = (call.excinfo.type, call.excinfo.value, call.excinfo.tb)
            error = exception(error_tuple)
            when = pytest_phase(item, when, error_tuple)
        outcome = result.outcome
        status = pytest_status(result, when, error)
        row['events'].append(event(when or call.when, outcome, error))
        if status != 'passed':
            row['status'] = status


def pytest_status(result, when, error):
    if getattr(result, 'wasxfail', None) is not None:
        status = 'xfailed' if result.skipped else 'xpassed'
    elif result.failed:
        status = 'failed' if when == 'call' and error and error['assertion'] else 'error'
    elif result.skipped:
        status = 'skipped'
    else:
        status = 'passed'
    return status


def run_pytest(report, args):
    import pytest

    observer = PytestObserver(report)

    class Plugin:
        @pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_makereport(self, item, call):
            result = yield
            observer.record(item, call, result.get_result())

    code = int(pytest.main(args, plugins=[observer, Plugin()]))
    report.data['completed'] = code in (0, 1, 2, 5)
    return code


def source(test):
    try:
        path = inspect.getsourcefile(type(test))
        return str(Path(path).absolute()) if path else None
    except (TypeError, OSError):
        return None


def flatten(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from flatten(item)
        else:
            yield item


class Result(unittest.TextTestResult):
    def __init__(self, report, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.report = report
        self.rows = {}

    def startTest(self, test):
        super().startTest(test)
        row = {'id': test.id(), 'file': source(test), 'status': 'passed', 'events': []}
        self.rows[id(test)] = row
        self.report.data['tests'].append(row)

    def record(self, test, status, error=None, subtest=None):
        row = self.rows.get(id(test))
        if row is None:
            self.fixture_error(test, error)
            return
        when = unittest_phase(error, subtest) if error else 'call'
        if when != 'call' and status == 'failed':
            status = 'error'
        outcome = 'failed' if status in ('failed', 'error', 'xfailed', 'xpassed') else status
        row['events'].append(
            event(when or 'call', outcome, exception(error) if error else None, subtest)
        )
        if status != 'passed':
            row['status'] = status

    def fixture_error(self, test, error):
        if error:
            self.report.error('teardown' if test.id().startswith('tearDown') else 'setup', error)

    def addSuccess(self, test):
        super().addSuccess(test)
        self.record(test, 'passed')

    def addFailure(self, test, err):
        super().addFailure(test, err)
        self.record(test, 'failed', err)

    def addError(self, test, err):
        super().addError(test, err)
        self.record(test, 'error', err)

    def addSkip(self, test, reason):
        super().addSkip(test, reason)
        if id(test) in self.rows:
            self.record(test, 'skipped')
            return
        parents = [row for row in self.rows.values() if test.id().startswith(row['id'] + ' ')]
        if len(parents) == 1:
            parents[0]['events'].append(event('call', 'skipped', subtest=test.id()))
            parents[0]['status'] = 'skipped'
        else:
            self.report.data['errors'].append(
                {
                    'phase': 'runner',
                    'type': 'unittest.UnboundSkip',
                    'message': reason,
                    'assertion': False,
                }
            )

    def addExpectedFailure(self, test, err):
        super().addExpectedFailure(test, err)
        self.record(test, 'xfailed', err)

    def addUnexpectedSuccess(self, test):
        super().addUnexpectedSuccess(test)
        self.record(test, 'xpassed')

    def addSubTest(self, test, subtest, err):
        super().addSubTest(test, subtest, err)
        status = (
            'passed'
            if err is None
            else 'failed'
            if issubclass(err[0], test.failureException)
            else 'error'
        )
        self.record(test, status, err, subtest.id())


def run_unittest(report, args):
    class Program(unittest.TestProgram):
        test: unittest.TestSuite
        testLoader: unittest.TestLoader

        def createTests(self, from_discovery=False, Loader=None):
            super().createTests(from_discovery, Loader)
            report.data['collected'] = [
                {'id': test.id(), 'file': source(test)} for test in flatten(self.test)
            ]
            for message in self.testLoader.errors:
                report.data['errors'].append(
                    {
                        'phase': 'discovery',
                        'type': 'unittest.DiscoveryError',
                        'message': message,
                        'assertion': False,
                    }
                )

    runner = unittest.TextTestRunner(resultclass=lambda *a, **kw: Result(report, *a, **kw))
    program = Program(module=None, argv=['unittest', *args], testRunner=runner, exit=False)
    report.data['completed'] = True
    return 0 if program.result.wasSuccessful() else 1


def main():
    framework, destination, run_id, *args = sys.argv[1:]
    report = Report(framework, run_id)
    # Match `python -m` import behavior without making the bridge directory importable.
    sys.path[0] = os.getcwd()
    try:
        code = run_pytest(report, args) if framework == 'pytest' else run_unittest(report, args)
    except BaseException:
        report.error('runner', sys.exc_info())
        code = 2
    write_report(report, destination, code)
    return code


def write_report(report, destination, code):
    report.data['exitCode'] = code
    with open(destination, 'x', encoding='utf-8') as output:
        os.chmod(destination, 0o600)
        json.dump(report.data, output, ensure_ascii=True)


if __name__ == '__main__':
    raise SystemExit(main())
