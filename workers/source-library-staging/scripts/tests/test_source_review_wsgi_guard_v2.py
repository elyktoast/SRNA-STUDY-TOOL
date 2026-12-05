"""Exercise staging deployment identity checks without opening a database connection."""
import ast
from pathlib import Path
import unittest

SOURCE = Path(__file__).resolve().parents[1] / "source_review_wsgi_v2.py"
tree = ast.parse(SOURCE.read_text())
function = next(n for n in tree.body if isinstance(n, ast.FunctionDef)
                and n.name == "validate_staging_configuration")
error_class = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "ConfigurationError")
scope = {}
exec(compile(ast.Module(body=[error_class, function], type_ignores=[]), str(SOURCE), "exec"), scope)
validate = scope["validate_staging_configuration"]


class StagingConfigurationTests(unittest.TestCase):
    def setUp(self):
        self.env = {
            "STAGING_ONLY": "true",
            "STAGING_DATABASE_URL": "postgresql://postgres:fake@db.xqyasyambwdyhsjkftqu.supabase.co:5432/postgres",
            "STAGING_R2_ACCOUNT_ID": "staging-account",
            "STAGING_R2_ACCESS_KEY_ID": "fake",
            "STAGING_R2_SECRET_ACCESS_KEY": "fake",
            "SUPABASE_URL": "https://xqyasyambwdyhsjkftqu.supabase.co",
            "SUPABASE_ANON_KEY": "fake",
            "STAGING_RECEIPT_SIGNING_SECRET": "x" * 64,
        }

    def test_staging_direct_connection_allowed(self):
        self.assertTrue(validate(self.env))

    def test_staging_pooler_connection_allowed(self):
        self.env["STAGING_DATABASE_URL"] = (
            "postgresql://postgres.xqyasyambwdyhsjkftqu:fake@aws-0-us-east-1.pooler.supabase.com:6543/postgres")
        self.assertTrue(validate(self.env))

    def test_missing_or_wrong_environment_fails(self):
        for key, value in (("STAGING_ONLY", "false"),
                           ("STAGING_DATABASE_URL", ""),
                           ("SUPABASE_ANON_KEY", "")):
            with self.subTest(key=key):
                env = {**self.env, key: value}
                with self.assertRaises(RuntimeError):
                    validate(env)

    def test_other_projects_and_lookalikes_fail(self):
        for key, value in (
            ("STAGING_DATABASE_URL", "postgresql://postgres:fake@db.raosktgigbzypemrkrts.supabase.co/postgres"),
            ("STAGING_DATABASE_URL", "postgresql://postgres:fake@db.xqyasyambwdyhsjkftqu.supabase.co.evil.test/postgres"),
            ("STAGING_DATABASE_URL", "postgresql://postgres.otherproject:fake@aws-0-us-east-1.pooler.supabase.com/postgres"),
            ("SUPABASE_URL", "https://raosktgigbzypemrkrts.supabase.co"),
            ("SUPABASE_URL", "https://xqyasyambwdyhsjkftqu.supabase.co.evil.test"),
            ("SUPABASE_URL", "http://xqyasyambwdyhsjkftqu.supabase.co"),
            ("SUPABASE_URL", "https://xqyasyambwdyhsjkftqu.supabase.co:8443"),
            ("SUPABASE_URL", "https://xqyasyambwdyhsjkftqu.supabase.co/extra"),
            ("STAGING_DATABASE_URL", "postgresql://evil.xqyasyambwdyhsjkftqu:fake@aws-0-us-east-1.pooler.supabase.com:6543/postgres"),
            ("STAGING_DATABASE_URL", "postgresql://postgres:fake@db.xqyasyambwdyhsjkftqu.supabase.co:5432/other"),
            ("STAGING_DATABASE_URL", "postgresql://postgres.xqyasyambwdyhsjkftqu:fake@db.xqyasyambwdyhsjkftqu.supabase.co:5432/postgres"),
            ("STAGING_DATABASE_URL", "postgresql://postgres:fake@aws-0-us-east-1.pooler.supabase.com:6543/postgres"),
        ):
            with self.subTest(key=key, value=value):
                with self.assertRaises(RuntimeError):
                    validate({**self.env, key: value})


if __name__ == "__main__":
    unittest.main()


class DatabaseConnectionOptionTests(unittest.TestCase):
    def test_every_service_connection_detects_a_dead_socket(self):
        options = next(n for n in tree.body if isinstance(n, ast.Assign)
                       and any(getattr(t, "id", None) == "DB_CONNECT_OPTIONS" for t in n.targets))
        values = ast.literal_eval(options.value)
        self.assertEqual(values["keepalives"], 1)
        self.assertLessEqual(values["keepalives_idle"] + values["keepalives_interval"] * values["keepalives_count"], 90)
        self.assertLessEqual(values["tcp_user_timeout"], 90000)
        self.assertEqual(values["sslmode"], "require")
        build = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "build_app")
        connects = [c for c in ast.walk(build) if isinstance(c, ast.Call)
                    and getattr(c.func, "attr", None) == "connect" and getattr(c.func.value, "id", None) == "psycopg"]
        self.assertEqual(len(connects), 2)
        for call in connects:
            self.assertTrue(any(k.arg is None and getattr(k.value, "id", None) == "DB_CONNECT_OPTIONS"
                                for k in call.keywords))
