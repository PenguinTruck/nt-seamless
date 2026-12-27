test:
	python3 -m py_compile orchestrator/*.py
	python3 orchestrator/tests/test_orchestrator.py

clean:
	rm -rf __pycache__ orchestrator/__pycache__ orchestrator/tests/__pycache__

.PHONY: test clean
