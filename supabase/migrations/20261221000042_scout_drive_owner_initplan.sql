SET LOCAL lock_timeout = '2s';
DO $guard$
BEGIN
 IF (SELECT count(*) FROM pg_policies
     WHERE schemaname='public' AND tablename='my_drives'
       AND (policyname,cmd) IN (('own drives read','SELECT'),('own drives delete','DELETE'))
       AND qual='(user_id = auth.uid())' AND with_check IS NULL) <> 2 THEN
   RAISE EXCEPTION 'Unexpected drive policies. Review before applying.';
 END IF;
END $guard$;
ALTER POLICY "own drives read" ON public.my_drives USING (user_id = (SELECT auth.uid()));
ALTER POLICY "own drives delete" ON public.my_drives USING (user_id = (SELECT auth.uid()));
