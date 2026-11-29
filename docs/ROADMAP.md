# Agentic Kit roadmap

## v0.9.0 — Beta

The release ships the native TypeScript workflow for OpenCode 2.4.2.
It includes environment inspection and human-confirmed preparation,
explicit role models, independent design validation, task navigation,
structured TDD, Python Quality Gates, independent review and acceptance.

OpenCode manages installation, updates and removal. The superseded
v0.8.x implementation is no longer supported.

[Installation](distribution.md) · [Workflow](workflow.md)

## Post-release priorities

### Architecture and code quality

- Audit responsibility boundaries, SOLID compliance and object-oriented design.
- Improve encapsulation, composition and dependency inversion where justified.
- Eliminate circular and Core-to-Infrastructure dependencies.
- Review large services and reduce excessive complexity and CRAP.
- Improve test coverage and expand mutation testing.
- Investigate remaining duplication and Knip findings.
- Optimize integration test execution without weakening verification.
- Resolve dependency security exceptions before their expiration.

Preserve deterministic workflow contracts, evidence integrity and
independent review guarantees throughout refactoring.

### Practical stabilization

- Evaluate the workflow across independent real-world Python projects.
- Improve independent workflow result presentation when OpenCode supplies
  appropriate native capabilities.
- Revisit evidence coverage for ignored imports when justified by practical need.
- Improve usability, reliability and recovery based on practical experience.

WF-03C.2 remains outside the current scope.

## v1.0.0 — First stable release

Stabilize the public workflow contracts and user interfaces based on
practical experience and the results of architecture and quality improvements.

Release scope and priorities may change based on actual findings.

See [technical debt](technical-debt.md) for tracked limitations and decisions.
