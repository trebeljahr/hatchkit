import importlib.util,io,json,os,pathlib,tempfile,unittest
from contextlib import redirect_stdout
from unittest.mock import patch
p=pathlib.Path(__file__).parent/'src/templates/security-controller/publish-report.py'
spec=importlib.util.spec_from_file_location('report',p);report=importlib.util.module_from_spec(spec);spec.loader.exec_module(report)
TOKEN='t'*43
BODY={'title':'Dependencies','needs':[{'what':'app-a: update held','detail':'Decide in the app.'}],'info':['Landed: app-b']}

class Answer:
    def __init__(self,body):self.body=body
    def __enter__(self):return self
    def __exit__(self,*a):return False
    def read(self,n):return json.dumps(self.body).encode()

class Opener:
    def __init__(self,body=None):self.requests=[];self.body=body or {'accepted':True,'needs':1,'info':1}
    def open(self,request,timeout):self.requests.append(request);return Answer(self.body)

class ReportPublisher(unittest.TestCase):
    def run_main(self,config,body=BODY,name='dependencies',opener=None):
        with tempfile.TemporaryDirectory() as folder:
            if config is not None:(pathlib.Path(folder)/'dependencies.json').write_text(json.dumps(config))
            out=io.StringIO()
            with patch.object(report,'CONFIG_DIR',pathlib.Path(folder)),redirect_stdout(out):
                code=report.main(['x',name],io.StringIO(json.dumps(body)),opener)
            return code,out.getvalue()

    def test_posts_the_report_to_its_own_path_with_its_key(self):
        opener=Opener()
        code,out=self.run_main({'url':'https://monitor.example.com/report/dependencies','token':TOKEN},opener=opener)
        self.assertEqual(code,0);self.assertEqual(json.loads(out),{'ok':True,'needs':1,'info':1})
        (request,)=opener.requests
        self.assertEqual(request.full_url,'https://monitor.example.com/report/dependencies')
        self.assertEqual(request.get_header('Authorization'),'Bearer '+TOKEN)
        self.assertEqual(request.get_header('User-agent'),'hatchkit-report-publisher/1.0')
        sent=json.loads(request.data)
        self.assertEqual(sent['schema'],1);self.assertEqual(sent['needs'],BODY['needs']);self.assertEqual(sent['info'],BODY['info'])
        self.assertTrue(sent['generatedAt'].endswith('+00:00'))
        self.assertNotIn(TOKEN,out)

    def test_a_host_without_the_report_says_so_and_sends_nothing(self):
        opener=Opener()
        code,out=self.run_main(None,opener=opener)
        self.assertEqual(code,3);self.assertEqual(json.loads(out)['error'],'NotConfigured');self.assertEqual(opener.requests,[])

    def test_refuses_other_destinations_bad_keys_and_bad_bodies(self):
        for url in ('http://monitor.example.com/report/dependencies','https://monitor.example.com/report/other',
                    'https://monitor.example.com/ping/dependencies','https://monitor.example.com/report/dependencies?x=1'):
            with self.assertRaises(ValueError):self.run_main({'url':url,'token':TOKEN},opener=Opener())
        with self.assertRaises(ValueError):self.run_main({'url':'https://monitor.example.com/report/dependencies','token':'short'},opener=Opener())
        good={'url':'https://monitor.example.com/report/dependencies','token':TOKEN}
        for body in ({'needs':[]},{'title':'T','needs':'x'},{'title':'T','info':['x'*70000]}):
            with self.assertRaises(ValueError):self.run_main(good,body=body,opener=Opener())
        with self.assertRaises(ValueError):self.run_main(good,name='../etc',opener=Opener())
        with self.assertRaises(ValueError):self.run_main(good,opener=Opener({'accepted':False}))
        with self.assertRaises(ValueError):report.NoRedirect().redirect_request()

if __name__=='__main__':unittest.main()
