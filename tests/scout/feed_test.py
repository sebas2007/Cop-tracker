import runpy,tempfile,sys,json
from pathlib import Path
ns=runpy.run_path(sys.argv[1],run_name="test_module")
save=ns["scout_save"]
review=ns["scout_review"]
points={1:(40.7,-73.5),2:(40.8,-73.5)}
names={"I U WILLETS RD":{1},"W WILLIS AVE":{1}}
assert review(points,names,"IU WILLETS RD","WILLIS AVE")["status"]=="review"
assert review(points,names,"AAA","BBB")["status"]=="unresolved"
names={"E FRONT ST":{1,2},"MERRICK AVE":{1,2}}
assert review(points,names,"FRONT ST","MERRICK AVE")["status"]=="ambiguous"
with tempfile.TemporaryDirectory() as tmp:
    save.__globals__["OUT"]=tmp
    path=Path(tmp)/'ny.json'
    doc=json.loads(Path(sys.argv[2]).read_text())
    save(doc,{})
    assert json.loads(path.read_text())==doc
    for rows,time in [([],doc["data_to"]),(doc["c"],"1990-01-01"),([r for r in doc["c"] if r[6]!="nassau"],doc["data_to"]),(doc["c"][:100],doc["data_to"])]:
        try: save(dict(doc,c=rows,data_to=time),{})
        except RuntimeError: pass
        else: raise AssertionError('Bad update accepted')
        assert json.loads(path.read_text())==doc
        assert json.loads((Path(tmp)/'ny-coverage.json').read_text())["publish_blocked"]
print("PASS 3 candidate checks, successful publication to temporary directory, 4 rejected feed regressions")
