import json, pathlib, runpy, sys, tempfile, types
from unittest.mock import patch
with patch.dict(sys.modules,{k:types.ModuleType(k) for k in ('cams','trafficcams','crashes','fetch')}):
    job=runpy.run_path("logger/actions_job.py")
with tempfile.TemporaryDirectory() as tmp:
    root=pathlib.Path(tmp)
    src=root/'new'
    dest=root/'tc'
    src.mkdir()
    dest.mkdir()
    index=dict(t=100, tiles={"a":1,"b":1})
    for folder in (src,dest):
        (folder/'index.json').write_text(json.dumps(index))
        for tile in index['tiles']:
            (folder/(tile+'.json')).write_text('[1]')
    for invalid in [dict(t=99,tiles=index['tiles']),dict(t=101,tiles={'a':1}),dict(t=101,tiles={'a':2,'b':1})]:
        (src/'index.json').write_text(json.dumps(invalid))
        try:job['publish_tiles'](src,dest)
        except ValueError:pass
        else:raise AssertionError('Invalid snapshot accepted')
        assert json.loads((dest/'index.json').read_text())==index
    (src/'index.json').write_text(json.dumps(dict(index,t=105)))
    job['publish_tiles'](src,dest)
    assert json.loads((dest/'index.json').read_text())['t']==105
    print("PASS older snapshot, coverage loss, partial tile, successful replacement")
