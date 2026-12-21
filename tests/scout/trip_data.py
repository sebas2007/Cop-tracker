import sys,pathlib
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]))
from logger import transit_build as m
import tempfile,os,zipfile,io,json
with tempfile.TemporaryDirectory() as tmp:
 m.OUT=tmp;os.mkdir(tmp+'/transit')
 b=io.BytesIO()
 with zipfile.ZipFile(b,'w') as z:
  for f,body in dict(routes='route_id,route_short_name\n1,X',trips='trip_id,service_id,route_id,shape_id\nt1,a,1,f1\nt2,b,1,f2',stops='stop_id,stop_name,stop_lat,stop_lon\n1,A,40,-73\n2,B,40.1,-73',stop_times='trip_id,stop_sequence,stop_id,departure_time\nt1,1,1,23:55:00\nt1,2,2,24:01:00\nt2,1,1,23:55:00\nt2,2,2,24:01:00',shapes='shape_id,shape_pt_sequence,shape_pt_lon,shape_pt_lat\nf1,1,-73,40\nf1,2,-73,40.1').items():z.writestr(f+'.txt',body)
 m.active_days=lambda z:{'20261220':{'a'},'20261221':{'b'}}
 z=zipfile.ZipFile(b)
 t=m.timetable(z,'L:',lambda x:'L:'+x,True)
 assert len(t['pats'])==2
 m.build_extras({'lirr':z,'q':z},t)
 n=json.load(open(tmp+'/transit/network.json'));assert n['shapes']==1 and n['areas'][0]['key']=='q'
