"""Run Python v3.1.4 configuration behavior with synthetic files and no Qt app.

Usage: python docs/archive/parity/probe-python.py <original-nmodm checkout>
Only translation/UI notifications are stubbed; filesystem operations are real.
"""
import ast
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import types

repo = Path(sys.argv[1]).resolve()
i18n = types.ModuleType('src.i18n')
i18n.t = lambda key, **kwargs: key
sys.modules['src.i18n'] = i18n
spec = importlib.util.spec_from_file_location('audited_config', repo / 'src/config/config_manager.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

with tempfile.TemporaryDirectory(prefix='nmodm-python-parity-') as temp:
    root = Path(temp)
    manager = module.ConfigManager()
    manager.root_dir = root
    manager.onlinefix_dir = root / 'OnlineFix'
    manager.onlinefix_dir.mkdir()
    manager.config_file = manager.onlinefix_dir / 'gconfig.ini'
    game_dir = root / 'Game with spaces' / '中文'
    game_dir.mkdir(parents=True)
    game = game_dir / 'nightreign.exe'
    game.write_text('fixture - never execute')
    wrong = game_dir / 'other.exe'
    wrong.write_text('fixture')
    results = {}
    manager.config_file.write_text(f'"{game}"\r\n', encoding='utf8')
    results['CFG-01-read-python-path'] = manager.get_game_path() == str(game)
    manager.config_file.write_text('', encoding='utf8')
    results['CFG-02-empty-config'] = manager.get_game_path()
    results['CFG-03-save-missing-path'] = manager.set_game_path(str(root / 'missing/nightreign.exe'))
    results['CFG-04-save-wrong-exe'] = manager.set_game_path(str(wrong))
    results['CFG-05-save-directory'] = manager.set_game_path(str(game_dir))
    manager.set_game_path(str(game))
    results['CFG-06-written-text'] = manager.config_file.read_text(encoding='utf8') == f'"{game}"\n'
    # ConfigPage trims the input before passing it to ConfigManager.
    results['CFG-07-ui-trimmed-input'] = manager.set_game_path(f' {game} '.strip())
    for name in ['OnlineFix.ini', 'OnlineFix64.dll', 'dlllist.txt', 'winmm.dll']:
        (manager.onlinefix_dir / name).write_text('fixture')
    # Avoid success log lines mixing with the machine-readable JSON output.
    import contextlib
    import io
    with contextlib.redirect_stdout(io.StringIO()):
        results['CFG-08-complete-python-onlinefix'] = manager.ensure_onlinefix_available()
        (manager.onlinefix_dir / 'steam_api64.dll').write_text('replacement')
        (manager.onlinefix_dir / 'dlllist.txt').unlink()
        results['CFG-08-missing-dlllist-onlinefix'] = manager.ensure_onlinefix_available()
    # Execute the original Qt page method without importing Qt or constructing a window.
    page_file = repo / 'src/ui/pages/config_page.py'
    tree = ast.parse(page_file.read_text(encoding='utf8'))
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == 'ConfigPage')
    method = next(n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name == 'restore_steam_api_dll')
    extracted = ast.Module(body=[method], type_ignores=[])
    scope = {'os': os, 't': i18n.t}
    exec(compile(extracted, str(page_file), 'exec'), scope)
    events = []
    page = types.SimpleNamespace(config_manager=manager, show_status=lambda *args: events.append(args),
        dll_restore_btn=types.SimpleNamespace(setVisible=lambda value: None), check_system_status=lambda: None)
    steam = game_dir / 'steam_api64.dll'
    steam.write_text('original')
    scope['restore_steam_api_dll'](page)
    results['CFG-09-dll-replace'] = {'content': steam.read_text(), 'backupContent': Path(str(steam) + '.bak').read_text()}
    print(json.dumps({'harness': 'original ConfigManager and AST-extracted original UI method; real temporary fs', 'results': results}, ensure_ascii=True, indent=2))
